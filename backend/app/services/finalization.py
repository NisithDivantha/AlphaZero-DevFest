"""Post-meeting transcript pipeline.

audio tracks -> chunks -> diarized transcription -> DOM fusion -> live/audio reconciliation
-> consolidation

Failures degrade gracefully: a chunk that cannot be transcribed is reported in
``warnings`` instead of silently disappearing. Live captions supplement the recorded-audio
transcript, and form the transcript when recorded audio produces no text.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path

from app.models.schemas import SpeakerInterval, TranscriptSegment
from app.services.audio import DEFAULT_CHUNK_SEC, AudioChunk, AudioProcessingError, split_audio
from app.services.consolidation import TranscriptConsolidator
from app.services.fusion import (
    DiarizedSegment,
    DomSpan,
    FusionConfig,
    FusionDiagnostics,
    SpeakerNamer,
    assign_ids,
    attribute_remote_chunk,
    local_track_segments,
    merge_adjacent,
    merge_tracks,
    normalize_dom,
)
from app.services.gemini_service import format_timestamp
from app.services.transcribe_service import AudioTranscriber, TranscriptionError

logger = logging.getLogger(__name__)

Splitter = Callable[[Path, Path], list[AudioChunk]]
ProgressCallback = Callable[[str, int, int], None]
"""(stage, current, total) reported while the pipeline runs."""


@dataclass(frozen=True, slots=True)
class TrackRecording:
    """A full-meeting recording of one track.

    ``start_offset_sec`` is the session time (seconds since the shared meeting clock
    origin) of the recording's first audio sample.
    """

    path: Path
    start_offset_sec: float = 0.0


@dataclass(slots=True)
class PipelineResult:
    """Final transcript with an audit trail."""

    segments: list[TranscriptSegment]
    raw_segments: list[TranscriptSegment] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    diagnostics: dict[str, FusionDiagnostics] = field(default_factory=dict)
    edited: int = 0
    rejected: int = 0


class TranscriptPipeline:
    """Builds the final, speaker-attributed, consolidated transcript."""

    def __init__(
        self,
        transcriber: AudioTranscriber,
        consolidator: TranscriptConsolidator,
        *,
        fusion_config: FusionConfig | None = None,
        splitter: Splitter | None = None,
        chunk_sec: int = DEFAULT_CHUNK_SEC,
    ) -> None:
        self._transcriber = transcriber
        self._consolidator = consolidator
        self._cfg = fusion_config or FusionConfig()
        self._splitter: Splitter = splitter or (
            lambda source, workdir: split_audio(source, workdir, chunk_sec=chunk_sec)
        )

    def run(
        self,
        *,
        remote: TrackRecording | None,
        local: TrackRecording | None,
        local_speaker_name: str,
        intervals: Sequence[SpeakerInterval],
        vocabulary: Sequence[str],
        title: str,
        workdir: Path,
        draft_transcript: Sequence[TranscriptSegment] = (),
        on_progress: ProgressCallback | None = None,
    ) -> PipelineResult:
        report = on_progress or (lambda _stage, _current, _total: None)
        result = PipelineResult(segments=[])
        dom_spans = normalize_dom(intervals, exclude_names=[local_speaker_name])
        namer = SpeakerNamer()

        report("preparing_audio", 0, 0)
        remote_chunks = self._split("remote", remote, workdir, result)
        local_chunks = self._split("local", local, workdir, result)
        total_chunks = len(remote_chunks) + len(local_chunks)
        done = 0

        def tick() -> None:
            nonlocal done
            done += 1
            report("transcribing", done, total_chunks)

        report("transcribing", 0, total_chunks)
        remote_segments = self._process_remote(
            remote, remote_chunks, dom_spans, namer, result, tick
        )
        local_segments = self._process_local(
            local, local_chunks, local_speaker_name, result, tick
        )

        if not remote_segments and not local_segments:
            if draft_transcript:
                result.warnings.append(
                    "Final transcription produced no text; using the live draft transcript."
                )
                merged = list(draft_transcript)
            else:
                merged = []
        else:
            merged = assign_ids(
                merge_adjacent(merge_tracks(remote_segments, local_segments, self._cfg), self._cfg)
            )
            unattributed = sum(1 for s in merged if s.speaker_source == "diarization-only")
            if unattributed:
                result.warnings.append(
                    f"{unattributed} segment(s) could not be matched to a named participant "
                    "and are labelled 'Speaker N'."
                )
            if draft_transcript:
                reconciliation = self._consolidator.reconcile_sources(
                    merged,
                    draft_transcript,
                    title=title,
                    vocabulary=vocabulary,
                )
                merged = reconciliation.segments
                result.warnings.extend(reconciliation.warnings)

        result.raw_segments = list(merged)
        report("consolidating", 0, 0)
        consolidated = self._consolidator.consolidate(
            merged,
            title=title,
            vocabulary=vocabulary,
            on_progress=lambda current, total: report("consolidating", current, total),
        )
        result.segments = consolidated.segments
        result.warnings.extend(consolidated.warnings)
        result.edited, result.rejected = consolidated.edited, consolidated.rejected
        return result

    # ------------------------------------------------------------------ tracks

    def _split(
        self,
        track: str,
        recording: TrackRecording | None,
        workdir: Path,
        result: PipelineResult,
    ) -> list[AudioChunk]:
        if recording is None:
            return []
        try:
            return self._splitter(recording.path, workdir / track)
        except AudioProcessingError as exc:
            result.warnings.append(f"The {track} audio could not be processed: {exc}")
            return []

    def _process_remote(
        self,
        recording: TrackRecording | None,
        chunks: Sequence[AudioChunk],
        dom_spans: Sequence[DomSpan],
        namer: SpeakerNamer,
        result: PipelineResult,
        tick: Callable[[], None],
    ) -> list[TranscriptSegment]:
        attributed: list[TranscriptSegment] = []
        for idx, diarized in self._transcribe_chunks("remote", recording, chunks, result, tick):
            segments, diagnostics = attribute_remote_chunk(
                diarized, dom_spans, namer=namer, cfg=self._cfg
            )
            result.diagnostics[f"remote-{idx}"] = diagnostics
            logger.info(
                "remote chunk %d: dom_lag=%.2fs mappings=%s",
                idx,
                diagnostics.dom_lag_sec,
                {k: v.name for k, v in diagnostics.mappings.items()},
            )
            attributed.extend(segments)
        return attributed

    def _process_local(
        self,
        recording: TrackRecording | None,
        chunks: Sequence[AudioChunk],
        local_speaker_name: str,
        result: PipelineResult,
        tick: Callable[[], None],
    ) -> list[TranscriptSegment]:
        segments: list[TranscriptSegment] = []
        for _idx, diarized in self._transcribe_chunks("local", recording, chunks, result, tick):
            segments.extend(local_track_segments(diarized, local_speaker_name))
        return segments

    def _transcribe_chunks(
        self,
        track: str,
        recording: TrackRecording | None,
        chunks: Sequence[AudioChunk],
        result: PipelineResult,
        tick: Callable[[], None],
    ) -> list[tuple[int, list[DiarizedSegment]]]:
        """Transcribe every chunk of a track; labels are namespaced per chunk."""
        if recording is None:
            return []
        out: list[tuple[int, list[DiarizedSegment]]] = []
        for idx, chunk in enumerate(chunks):
            shift = recording.start_offset_sec + chunk.offset_sec
            try:
                try:
                    raw = self._transcriber.transcribe(chunk.path, diarize=(track == "remote"))  # type: ignore[call-arg]
                except TypeError:
                    raw = self._transcriber.transcribe(chunk.path)
            except TranscriptionError as exc:
                logger.exception("%s chunk %d failed", track, idx)
                result.warnings.append(
                    f"The {track} audio from {format_timestamp(shift)} to "
                    f"{format_timestamp(shift + chunk.duration_sec)} could not be "
                    f"transcribed ({exc})."
                )
                tick()
                continue
            out.append(
                (
                    idx,
                    [
                        DiarizedSegment(
                            label=f"{track}{idx}:{seg.label}",
                            start_sec=seg.start_sec + shift,
                            end_sec=seg.end_sec + shift,
                            text=seg.text,
                        )
                        for seg in raw
                    ],
                )
            )
            tick()
        return out
