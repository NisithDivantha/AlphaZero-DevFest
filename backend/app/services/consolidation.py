"""Post-meeting transcript reconciliation and consolidation with a Gemini reasoning model.

The model reconciles recorded-audio and live-caption segments, then fixes recognition errors,
grammar, punctuation and name spellings. Speaker and timing metadata remain attached to
source segments. Text edits are validated and discarded if they look like a translation,
factual change or rewrite.
"""

from __future__ import annotations

import logging
import re
import time
from collections import Counter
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
_RECONCILIATION_MATCH_WINDOW_SEC = 30.0

CONSOLIDATION_SYSTEM_PROMPT = """\
You are a meticulous, light-touch copy editor of bilingual Sri Lankan meeting transcripts \
(English, Sinhala, and Sinhala-English code-switching) produced by speech recognition.

For each segment you are asked to clean, you should make ONLY minimal, surgical fixes:
- Remove accidental doubled/repeated words, stutters, and duplicated phrases (e.g. \
"hello hello", "testing one testing one") when meaning is unchanged.
- Remove or repair odd/corrupted characters and stray characters from unrelated scripts \
(Arabic, Malayalam, Telugu, Tamil, Devanagari, Gurmukhi, Korean, dotted circle ◌, stray \
symbols) into the intended Sinhala or English word using surrounding meeting context.
- Lightly clarify clearly misheard ASR words using surrounding context and the vocabulary \
list (participant names, product names, acronyms) so the sentence makes natural sense, \
plus fix basic punctuation and capitalization.

Hard rules:
1. DO NOT change much. Preserve the speaker's exact wording, sentence structure, tone, and \
register; NEVER rewrite, paraphrase, polish creatively, or summarize.
2. NEVER translate. Sinhala stays in Sinhala Unicode script; English words stay in English \
(Latin script), including when spoken inside a Sinhala sentence.
3. Your output must contain ONLY Sinhala Unicode, Latin (English), digits, and standard \
punctuation — zero stray characters from other scripts or broken Unicode marks.
4. NEVER add information that is not in the segment. NEVER remove substantive content.
5. NEVER change numbers, dates, times, amounts, or proper names unless the vocabulary list \
clearly shows the correct spelling.
6. If a segment is already clean or you are unsure, do not return it.
7. Return ONLY segments you changed, using their exact `id`. Context segments are \
read-only; never return them.
"""

RECONCILIATION_SYSTEM_PROMPT = """\
You reconcile two independent transcripts of the same bilingual Sri Lankan meeting: one \
transcribed from the saved audio and one produced as live captions.

Return groups covering every supplied segment exactly once. A group may contain one segment, \
or one saved-audio segment and one live-caption segment that represent the same spoken \
utterance. Do not group different utterances just because they discuss the same topic. \
Segments can only be matched when they have the same audio track and their timestamps are \
within 30 seconds.

For a one-segment group, copy its text exactly. For a matched pair, produce one faithful \
utterance using all complementary spoken content from both sources, removing only duplicated \
words and preferring the clearer recognition when they conflict. Never invent or remove \
substantive content. Never translate: Sinhala stays in Sinhala Unicode, and English words \
stay in Latin script, including within code-switched Sinhala sentences.

Return only the requested structured data. IDs identify source segments and must not be \
changed.\
"""


class _SegmentEdit(BaseModel):
    id: str
    text: str


class _EditBatch(BaseModel):
    edits: list[_SegmentEdit] = Field(default_factory=list)


class _ReconciledGroup(BaseModel):
    source_ids: list[str]
    text: str


class _ReconciliationBatch(BaseModel):
    groups: list[_ReconciledGroup] = Field(default_factory=list)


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


@dataclass(slots=True)
class TranscriptReconciliationResult:
    """Reconciled saved-audio and live-caption segments."""

    segments: list[TranscriptSegment]
    warnings: list[str] = field(default_factory=list)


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
    if before == 0 and after > 0 and not contains_foreign_script(original):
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

    def reconcile_sources(
        self,
        recorded_segments: Sequence[TranscriptSegment],
        live_segments: Sequence[TranscriptSegment],
        *,
        title: str = "",
        vocabulary: Sequence[str] = (),
    ) -> TranscriptReconciliationResult:
        """Use the LLM to deduplicate and reconcile both transcript sources."""
        candidates: list[tuple[str, TranscriptSegment]] = [
            *((f"audio:{seg.id}", seg) for seg in recorded_segments),
            *((f"live:{seg.id}", seg) for seg in live_segments),
        ]
        candidates.sort(
            key=lambda item: (
                item[1].timestamp_sec,
                item[1].track,
                item[0],
            )
        )
        result = TranscriptReconciliationResult(segments=[])
        if not recorded_segments or not live_segments:
            result.segments = [seg for _, seg in candidates]
            return result

        vocab_text = ", ".join(dict.fromkeys(v.strip() for v in vocabulary if v.strip()))
        for window in self._reconciliation_windows(candidates):
            try:
                batch = self._reconcile_window(window, title, vocab_text)
                result.segments.extend(self._apply_reconciliation(batch, window))
            except Exception as exc:
                logger.exception("Transcript reconciliation window failed")
                result.warnings.append(
                    "Could not reconcile a transcript window "
                    f"({type(exc).__name__}); both source segments were retained."
                )
                result.segments.extend(seg for _, seg in window)

        result.segments.sort(
            key=lambda seg: (seg.timestamp_sec, seg.track, seg.id)
        )
        return result

    def _reconciliation_windows(
        self, candidates: Sequence[tuple[str, TranscriptSegment]]
    ) -> list[list[tuple[str, TranscriptSegment]]]:
        """Keep nearby cross-source utterances together at consolidation window edges."""
        windows: list[list[tuple[str, TranscriptSegment]]] = []
        start = 0
        while start < len(candidates):
            end = min(start + self._window_size, len(candidates))
            if end < len(candidates):
                edge_sec = candidates[end - 1][1].timestamp_sec
                while (
                    end < len(candidates)
                    and candidates[end][1].timestamp_sec
                    <= edge_sec + _RECONCILIATION_MATCH_WINDOW_SEC
                ):
                    end += 1
            windows.append(list(candidates[start:end]))
            start = end
        return windows

    def _reconcile_window(
        self,
        window: Sequence[tuple[str, TranscriptSegment]],
        title: str,
        vocabulary: str,
    ) -> _ReconciliationBatch:
        source_text = "\n".join(
            f"[{source_id} | {format_timestamp(seg.timestamp_sec)} | {seg.track} | "
            f"{seg.speaker}]: {seg.text}"
            for source_id, seg in window
        )
        prompt = (
            f"Meeting title: {title or '(untitled)'}\n"
            f"Vocabulary (correct spellings): {vocabulary or '(none)'}\n\n"
            f"Segments from both sources:\n{source_text}\n\n"
            "Return JSON with `groups`. Each group has `source_ids` and `text`. "
            "Every supplied source ID must appear exactly once across all groups. "
            "A group may contain at most two IDs: one `audio:` ID and one `live:` ID. "
            "Only pair the same spoken utterance on the same track within 30 seconds. "
            "For a singleton, copy its text exactly."
        )
        return call_with_retries(
            lambda: self._generate(
                system=RECONCILIATION_SYSTEM_PROMPT,
                prompt=prompt,
                schema=_ReconciliationBatch,
            ),
            attempts=self._attempts,
            base_delay_sec=self._retry_base_delay_sec,
            description="transcript reconciliation",
            retry_if=is_transient_error,
            sleep=self._sleep,
        )

    @staticmethod
    def _apply_reconciliation(
        batch: _ReconciliationBatch,
        window: Sequence[tuple[str, TranscriptSegment]],
    ) -> list[TranscriptSegment]:
        sources = dict(window)
        expected_ids = set(sources)
        seen_ids: set[str] = set()
        reconciled: list[TranscriptSegment] = []

        for group in batch.groups:
            source_ids = group.source_ids
            if (
                not source_ids
                or len(source_ids) > 2
                or len(set(source_ids)) != len(source_ids)
                or any(source_id not in expected_ids for source_id in source_ids)
                or any(source_id in seen_ids for source_id in source_ids)
            ):
                raise ValueError("Reconciliation returned invalid or repeated source IDs")
            seen_ids.update(source_ids)
            group_sources = [(source_id, sources[source_id]) for source_id in source_ids]
            if len(group_sources) == 1:
                source_id, segment = group_sources[0]
                if source_id.split(":", 1)[0] not in {"audio", "live"}:
                    raise ValueError("Reconciliation returned an unknown source prefix")
                # Always preserve the original singleton verbatim even if the LLM tweaked
                # punctuation/whitespace in its echoed `text` field.
                reconciled.append(segment)
                continue

            text = group.text.strip()
            if not text:
                raise ValueError("Reconciliation returned empty text")

            source_names = {source_id.split(":", 1)[0] for source_id, _ in group_sources}
            first, second = group_sources[0][1], group_sources[1][1]
            if (
                source_names != {"audio", "live"}
                or first.track != second.track
                or abs(first.timestamp_sec - second.timestamp_sec)
                > _RECONCILIATION_MATCH_WINDOW_SEC
            ):
                raise ValueError("Reconciliation paired incompatible source segments")
            if not TranscriptConsolidator._valid_merged_text(
                text, [first.text, second.text]
            ):
                raise ValueError("Reconciliation output failed text validation")

            recorded = next(
                seg for source_id, seg in group_sources if source_id.startswith("audio:")
            )
            reconciled.append(recorded.model_copy(update={"text": text}))

        if seen_ids != expected_ids:
            raise ValueError("Reconciliation omitted source segments")
        return reconciled

    @staticmethod
    def _valid_merged_text(text: str, source_texts: Sequence[str]) -> bool:
        if not text or contains_foreign_script(text):
            return False
        max_source_length = max(len(source) for source in source_texts)
        if len(text) < max_source_length * 0.5:
            return False
        if len(text) > sum(len(source) for source in source_texts) * 1.6:
            return False
        source_digits = Counter(
            digit for source in source_texts for digit in _DIGITS_RE.findall(source)
        )
        if Counter(_DIGITS_RE.findall(text)) - source_digits:
            return False
        source_has_sinhala = any(_sinhala_count(source) for source in source_texts)
        if source_has_sinhala != bool(_sinhala_count(text)):
            return False
        return True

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
