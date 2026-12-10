"""Post-meeting transcript consolidation with a Gemini reasoning model.

The model fixes recognition errors, grammar, punctuation and name spellings in the fused
transcript. It never sees or changes speakers, timestamps or segment boundaries: it can
only return replacement text for existing segment ids. Every proposed edit is validated
and discarded if it looks like a translation, a factual change, or a rewrite.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Protocol

from pydantic import BaseModel, Field

from app.models.schemas import TranscriptSegment
from app.services.gemini_errors import is_transient_error
from app.services.gemini_service import contains_foreign_script, format_timestamp
from app.services.retry import call_with_retries

logger = logging.getLogger(__name__)

_DIGITS_RE = re.compile(r"\d+")
_SINHALA_RE = re.compile(r"[\u0D80-\u0DFF]")

CONSOLIDATION_SYSTEM_PROMPT = """\
You are a meticulous editor of bilingual Sri Lankan meeting transcripts (English, Sinhala, \
and Sinhala-English code-switching). The transcript was produced by speech recognition and \
may contain errors.

For each segment you are asked to edit, you may:
- Correct clear recognition errors, using surrounding context and the vocabulary list \
(participant names, product names, acronyms) to fix misheard words and spellings.
- Fix grammar, punctuation, capitalization and sentence boundaries.
- Remove stutters, accidental repetitions and false starts when meaning is unchanged.

Hard rules:
1. NEVER translate. Sinhala stays in Sinhala Unicode script; English words stay in English \
(Latin script), including when the speaker says them in a Sinhala sentence.
1b. Recognition errors often leave stray characters from other scripts (Malayalam, Telugu, \
Gurmukhi, Korean, ...) inside words. Repair each such word to the Sinhala or English word the \
speaker most likely said, using context. Your output must contain only Sinhala, Latin and \
punctuation characters.
2. NEVER add information that is not in the segment. NEVER remove substantive content.
3. NEVER change numbers, dates, times, amounts or proper names unless the vocabulary list \
clearly shows the correct spelling.
4. Keep the speaker's wording and register; do not paraphrase or summarize.
5. If a segment is already correct or you are unsure, do not return it.
6. Return ONLY segments you changed, using their exact `id`. Context segments are \
read-only; never return them.
"""


class _SegmentEdit(BaseModel):
    id: str
    text: str


class _EditBatch(BaseModel):
    edits: list[_SegmentEdit] = Field(default_factory=list)


class StructuredGenerator(Protocol):
    """Callable that returns a validated instance of ``schema`` for a prompt."""

    def __call__[T: BaseModel](self, *, system: str, prompt: str, schema: type[T]) -> T: ...


@dataclass(slots=True)
class ConsolidationResult:
    """Consolidated transcript plus an audit trail."""

    segments: list[TranscriptSegment]
    warnings: list[str] = field(default_factory=list)
    edited: int = 0
    rejected: int = 0


def _sinhala_count(text: str) -> int:
    return len(_SINHALA_RE.findall(text))


def validate_edit(original: str, proposed: str) -> str | None:
    """Return the replacement text, or None if the edit must be rejected.

    Edits are never mutated: an edit that still contains stray foreign-script characters is
    rejected whole, because deleting characters would turn words into non-words.
    """
    cleaned = proposed.strip()
    if not cleaned or cleaned == original or contains_foreign_script(cleaned):
        return None

    ratio = len(cleaned) / max(1, len(original))
    if not 0.5 <= ratio <= 1.6:
        return None

    if sorted(_DIGITS_RE.findall(original)) != sorted(_DIGITS_RE.findall(cleaned)):
        return None

    before, after = _sinhala_count(original), _sinhala_count(cleaned)
    if before > 0 and abs(after - before) / before > 0.5:
        return None
    if before == 0 and after > 0:
        return None  # an English-only segment must not become Sinhala
    return cleaned


def _format_segment(seg: TranscriptSegment) -> str:
    overlap = " [overlap]" if seg.is_overlap else ""
    ts = format_timestamp(seg.timestamp_sec)
    return f"[{seg.id} | {ts} | {seg.speaker}{overlap}]: {seg.text}"


class TranscriptConsolidator:
    """Consolidates a transcript window by window, failing safe to the original text."""

    def __init__(
        self,
        generate: StructuredGenerator,
        *,
        window_size: int = 40,
        context_size: int = 4,
        attempts: int = 3,
        retry_base_delay_sec: float = 2.0,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        if window_size < 1 or context_size < 0:
            raise ValueError("window_size must be >= 1 and context_size >= 0")
        self._generate = generate
        self._window_size = window_size
        self._context_size = context_size
        self._attempts = attempts
        self._retry_base_delay_sec = retry_base_delay_sec
        self._sleep = sleep

    def consolidate(
        self,
        segments: Sequence[TranscriptSegment],
        *,
        title: str = "",
        vocabulary: Sequence[str] = (),
        on_progress: Callable[[int, int], None] | None = None,
    ) -> ConsolidationResult:
        result = ConsolidationResult(segments=list(segments))
        if not segments:
            return result

        vocab_text = ", ".join(dict.fromkeys(v.strip() for v in vocabulary if v.strip()))
        total_windows = -(-len(segments) // self._window_size)
        for start in range(0, len(segments), self._window_size):
            window = result.segments[start : start + self._window_size]
            context = result.segments[max(0, start - self._context_size) : start]
            window_no = start // self._window_size + 1
            if on_progress is not None:
                on_progress(window_no - 1, total_windows)
            try:
                batch = self._edit_window(window, context, title, vocab_text)
            except Exception as exc:
                logger.exception("Consolidation window %d failed", window_no)
                result.warnings.append(
                    f"Consolidation of segments {window[0].id}-{window[-1].id} failed "
                    f"({type(exc).__name__}); original text kept."
                )
                continue
            self._apply(batch, {seg.id for seg in window}, result)
        return result

    def _edit_window(
        self,
        window: Sequence[TranscriptSegment],
        context: Sequence[TranscriptSegment],
        title: str,
        vocabulary: str,
    ) -> _EditBatch:
        context_text = "\n".join(_format_segment(s) for s in context) or "(none)"
        window_text = "\n".join(_format_segment(s) for s in window)
        prompt = (
            f"Meeting title: {title or '(untitled)'}\n"
            f"Vocabulary (correct spellings): {vocabulary or '(none)'}\n\n"
            f"Context (read-only, do not return):\n{context_text}\n\n"
            f"Segments to edit:\n{window_text}\n\n"
            "Return JSON with `edits`: only the changed segments, each with `id` and the "
            "full corrected `text`."
        )
        return call_with_retries(
            lambda: self._generate(
                system=CONSOLIDATION_SYSTEM_PROMPT, prompt=prompt, schema=_EditBatch
            ),
            attempts=self._attempts,
            base_delay_sec=self._retry_base_delay_sec,
            description="transcript consolidation",
            retry_if=is_transient_error,
            sleep=self._sleep,
        )

    @staticmethod
    def _apply(
        batch: _EditBatch, window_ids: set[str], result: ConsolidationResult
    ) -> None:
        index_by_id = {seg.id: i for i, seg in enumerate(result.segments)}
        seen: set[str] = set()
        for edit in batch.edits:
            idx = index_by_id.get(edit.id)
            if edit.id not in window_ids or idx is None or edit.id in seen:
                result.rejected += 1  # unknown id, outside this window, or duplicate
                continue
            seen.add(edit.id)
            current = result.segments[idx]
            accepted = validate_edit(current.text, edit.text)
            if accepted is None:
                result.rejected += 1
                continue
            result.segments[idx] = current.model_copy(update={"text": accepted})
            result.edited += 1
