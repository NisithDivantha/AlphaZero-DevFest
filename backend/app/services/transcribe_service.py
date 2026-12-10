"""Wrapper around ``gemini-3.5-transcribe`` (file mode) with speaker diarization.

Observed behaviour (scripts/probe_transcribe.py on the real API, ``v1beta``): each
``response.parts[i].audio_transcription`` has ``text`` and ``speaker_label`` (e.g. "spk:0").
Diarization alone returns NO timestamps. With ``word_timestamp`` also enabled, each segment
carries ``words`` with ``start_offset`` / ``end_offset`` strings such as "0.600s" relative to
the audio start, so segment bounds are the first word's start and the last word's end.
Word timestamps are therefore on by default; without them the parser fails loudly.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Callable, Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any, Protocol

from google import genai
from google.genai import types

from app.services.fusion import DiarizedSegment
from app.services.gemini_errors import is_transient_error
from app.services.gemini_service import drop_if_mostly_foreign_script
from app.services.retry import call_with_retries

logger = logging.getLogger(__name__)

_MIME_BY_SUFFIX = {
    ".flac": "audio/flac",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".webm": "audio/webm",
}
_DURATION_STR_RE = re.compile(r"^\s*(-?\d+(?:\.\d+)?)\s*s?\s*$")


class TranscriptionError(RuntimeError):
    """Raised when audio cannot be transcribed or the response cannot be parsed."""


class AudioTranscriber(Protocol):
    """Transcribes one audio file into diarized, timed segments (file-relative seconds)."""

    def transcribe(self, audio_path: Path) -> list[DiarizedSegment]: ...


def _to_seconds(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, timedelta):
        return value.total_seconds()
    if isinstance(value, bool):
        return None
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, str):
        match = _DURATION_STR_RE.match(value)
        return float(match.group(1)) if match else None
    return None


def _segment_bounds(tx: Any) -> tuple[float, float] | None:
    """Segment (start, end) seconds from segment offsets, else from first/last word."""
    start = _to_seconds(getattr(tx, "start_offset", None))
    end = _to_seconds(getattr(tx, "end_offset", None))
    if start is not None and end is not None:
        return start, end
    words = getattr(tx, "words", None) or []
    if words:
        w_start = _to_seconds(getattr(words[0], "start_offset", None))
        w_end = _to_seconds(getattr(words[-1], "end_offset", None))
        if w_start is not None and w_end is not None:
            return w_start, w_end
    return None


def _split_part_by_word_pauses(
    tx: Any,
    label: str,
    pause_split_sec: float,
) -> list[DiarizedSegment] | None:
    """Split a diarized part into natural turns using per-word timestamps when available."""
    words = getattr(tx, "words", None) or []
    if not words:
        return None
    timed_words: list[tuple[float, float, str]] = []
    for w in words:
        token = (getattr(w, "word", None) or getattr(w, "text", None) or "").strip()
        w_start = _to_seconds(getattr(w, "start_offset", None))
        w_end = _to_seconds(getattr(w, "end_offset", None))
        if not token or w_start is None or w_end is None:
            return None
        timed_words.append((max(0.0, w_start), max(w_start, w_end), token))

    groups: list[list[tuple[float, float, str]]] = [[timed_words[0]]]
    for item in timed_words[1:]:
        prev_end = groups[-1][-1][1]
        if item[0] - prev_end >= pause_split_sec:
            groups.append([item])
        else:
            groups[-1].append(item)

    if len(groups) <= 1:
        return None

    out: list[DiarizedSegment] = []
    for group in groups:
        text = drop_if_mostly_foreign_script(" ".join(token for _, _, token in group))
        if not text:
            continue
        out.append(
            DiarizedSegment(
                label=label,
                start_sec=group[0][0],
                end_sec=group[-1][1],
                text=text,
            )
        )
    return out


def parse_transcription_response(
    response: Any,
    *,
    pause_split_sec: float = 2.0,
) -> list[DiarizedSegment]:
    """Convert a diarized transcribe response into :class:`DiarizedSegment` objects."""
    segments: list[DiarizedSegment] = []
    for part in getattr(response, "parts", None) or []:
        tx = getattr(part, "audio_transcription", None)
        text = drop_if_mostly_foreign_script(
            getattr(tx, "text", None) or getattr(part, "text", None) or ""
        )
        if not text:
            continue

        bounds = _segment_bounds(tx) if tx is not None else None
        if bounds is None:
            raise TranscriptionError(
                "Transcription response has no segment timestamps. Enable "
                "word timestamps (TRANSCRIBE_WORD_TIMESTAMPS=true); diarization alone does not "
                "return times."
            )
        start, end = bounds
        label = (getattr(tx, "speaker_label", None) or "UNKNOWN").strip() or "UNKNOWN"
        split_segments = (
            _split_part_by_word_pauses(tx, label, pause_split_sec)
            if tx is not None and pause_split_sec > 0
            else None
        )
        if split_segments:
            segments.extend(split_segments)
        else:
            segments.append(
                DiarizedSegment(
                    label=label, start_sec=max(0.0, start), end_sec=max(start, end), text=text
                )
            )
    segments.sort(key=lambda s: (s.start_sec, s.end_sec))
    return segments


class GeminiTranscribeService:
    """Uploads an audio file and transcribes it with diarization enabled."""

    def __init__(
        self,
        client_factory: Callable[[], genai.Client],
        *,
        model: str = "gemini-3.5-transcribe",
        language_codes: Sequence[str] = (),
        word_timestamps: bool = True,
        attempts: int = 3,
        retry_base_delay_sec: float = 2.0,
        upload_timeout_sec: float = 300.0,
        poll_interval_sec: float = 1.0,
    ) -> None:
        self._client_factory = client_factory
        self._model = model
        self._language_codes = list(language_codes)
        self._word_timestamps = word_timestamps
        self._attempts = attempts
        self._retry_base_delay_sec = retry_base_delay_sec
        self._upload_timeout_sec = upload_timeout_sec
        self._poll_interval_sec = poll_interval_sec

    def transcribe(self, audio_path: Path, *, diarize: bool = True) -> list[DiarizedSegment]:
        client = self._client_factory()
        mime_type = _MIME_BY_SUFFIX.get(audio_path.suffix.lower(), "audio/flac")

        uploaded = call_with_retries(
            lambda: client.files.upload(file=str(audio_path), config={"mime_type": mime_type}),
            attempts=self._attempts,
            base_delay_sec=self._retry_base_delay_sec,
            description=f"upload {audio_path.name}",
            retry_if=is_transient_error,
        )
        try:
            uploaded = self._wait_until_active(client, uploaded)
            config = types.GenerateContentConfig(
                audio_transcription_config=types.AudioTranscriptionConfig(
                    diarization=True if diarize else None,
                    word_timestamp=self._word_timestamps or None,
                    language_codes=self._language_codes or None,
                )
            )
            response = call_with_retries(
                lambda: client.models.generate_content(
                    model=self._model, contents=[uploaded], config=config
                ),
                attempts=self._attempts,
                base_delay_sec=self._retry_base_delay_sec,
                description=f"transcribe {audio_path.name}",
                retry_if=is_transient_error,
            )
            return parse_transcription_response(response)
        except TranscriptionError:
            raise
        except Exception as exc:
            raise TranscriptionError(f"Transcription of {audio_path.name} failed: {exc}") from exc
        finally:
            name = getattr(uploaded, "name", None)
            if name:
                try:
                    client.files.delete(name=name)
                except Exception:
                    logger.warning("Failed to delete uploaded Gemini file %s", name, exc_info=True)

    def _wait_until_active(self, client: genai.Client, uploaded: Any) -> Any:
        deadline = time.monotonic() + self._upload_timeout_sec
        while True:
            raw_state = getattr(uploaded, "state", None)
            state = str(getattr(raw_state, "name", raw_state) or "").upper()
            if "FAILED" in state:
                raise TranscriptionError("Gemini file processing failed")
            if "PROCESSING" not in state:
                return uploaded
            if time.monotonic() > deadline:
                raise TranscriptionError("Timed out waiting for Gemini to process the upload")
            time.sleep(self._poll_interval_sec)
            uploaded = client.files.get(name=uploaded.name)
