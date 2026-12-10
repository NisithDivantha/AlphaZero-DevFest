"""End-to-end tests for the transcript pipeline and the Gemini response parser."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from google.genai import types
from pydantic import BaseModel

from app.models.schemas import SpeakerInterval, TranscriptSegment
from app.services.audio import AudioChunk
from app.services.consolidation import (
    TranscriptConsolidator,
    _EditBatch,
    _ReconciliationBatch,
    _SegmentEdit,
)
from app.services.finalization import TrackRecording, TranscriptPipeline
from app.services.fusion import DiarizedSegment
from app.services.transcribe_service import TranscriptionError, parse_transcription_response


def iv(start: float, end: float, *names: str) -> SpeakerInterval:
    return SpeakerInterval(
        start_sec=start, end_sec=end, speakers=list(names), is_overlap=len(names) > 1
    )


class FakeTranscriber:
    """Returns canned segments per audio file name; raises for names in ``fail``."""

    def __init__(self, by_name: dict[str, list[DiarizedSegment]], fail: set[str] = frozenset()):
        self._by_name = by_name
        self._fail = fail

    def transcribe(self, audio_path: Path) -> list[DiarizedSegment]:
        if audio_path.name in self._fail:
            raise TranscriptionError("boom")
        return self._by_name.get(audio_path.name, [])


def fake_splitter(layout: dict[str, list[tuple[str, float, float]]]):
    """Maps a source file name to [(chunk_name, offset, duration)]."""

    def split(source: Path, workdir: Path) -> list[AudioChunk]:
        return [AudioChunk(workdir / n, off, dur) for n, off, dur in layout[source.name]]

    return split


def seg(label: str, start: float, end: float, text: str) -> DiarizedSegment:
    return DiarizedSegment(label=label, start_sec=start, end_sec=end, text=text)


class NoopGenerator:
    def __call__[T: BaseModel](self, *, system: str, prompt: str, schema: type[T]) -> T:
        return schema()


def make_pipeline(transcriber, layout, generator=None) -> TranscriptPipeline:
    consolidator = TranscriptConsolidator(generator or NoopGenerator(), sleep=lambda _s: None)
    return TranscriptPipeline(transcriber, consolidator, splitter=fake_splitter(layout))


def test_pipeline_fuses_both_tracks_applies_offsets_and_chunk_shifts(tmp_path: Path) -> None:
    # Session timeline: Amal talks 10-30s, Bimal 30-50s (remote), Dilan (local) 52-55s.
    # Remote recording starts 1.0s into the session; the second chunk starts 20s later.
    intervals = [iv(10, 30, "Amal"), iv(30, 50, "Bimal"), iv(52, 55, "Dilan")]
    transcriber = FakeTranscriber(
        {
            "r0.flac": [seg("spk_1", 9.0, 19.0, "hello from amal")],
            "r1.flac": [
                seg("spk_1", 3.0, 9.0, "amal again"),  # labels are chunk-local
                seg("spk_2", 10.0, 19.0, "bimal here"),
            ],
            "l0.flac": [seg("spk_1", 50.9, 54.0, "dilan speaking")],
        }
    )
    layout = {
        "remote_upload": [("r0.flac", 0.0, 20.0), ("r1.flac", 20.0, 40.0)],
        "local_upload": [("l0.flac", 0.0, 60.0)],
    }
    pipeline = make_pipeline(transcriber, layout)

    result = pipeline.run(
        remote=TrackRecording(tmp_path / "remote_upload", start_offset_sec=1.0),
        local=TrackRecording(tmp_path / "local_upload", start_offset_sec=1.0),
        local_speaker_name="Dilan",
        intervals=intervals,
        vocabulary=[],
        title="t",
        workdir=tmp_path,
    )

    by_text = {s.text: s for s in result.segments}
    assert by_text["hello from amal"].speaker == "Amal"
    assert by_text["hello from amal"].timestamp_sec == 10.0     # 9.0 + 1.0 offset
    assert by_text["amal again"].timestamp_sec == 24.0          # 3 + 20 chunk + 1.0
    assert by_text["bimal here"].timestamp_sec == 31.0
    assert by_text["dilan speaking"].speaker == "Dilan"
    assert by_text["dilan speaking"].speaker_source == "local-track"
    assert [s.id for s in result.segments] == [f"seg-{i:05d}" for i in range(1, 5)]
    assert result.segments == sorted(result.segments, key=lambda s: s.timestamp_sec)
    assert set(result.diagnostics) == {"remote-0", "remote-1"}


def test_failed_chunk_is_reported_not_silently_dropped(tmp_path: Path) -> None:
    transcriber = FakeTranscriber(
        {"r0.flac": [seg("a", 0, 5, "first part")]}, fail={"r1.flac"}
    )
    layout = {"remote_upload": [("r0.flac", 0.0, 1200.0), ("r1.flac", 1200.0, 600.0)]}
    result = make_pipeline(transcriber, layout).run(
        remote=TrackRecording(tmp_path / "remote_upload"),
        local=None,
        local_speaker_name="Dilan",
        intervals=[],
        vocabulary=[],
        title="t",
        workdir=tmp_path,
    )
    assert [s.text for s in result.segments] == ["first part"]
    assert any("20:00" in w and "30:00" in w and "could not be transcribed" in w
               for w in result.warnings)


def test_falls_back_to_live_draft_when_final_transcription_yields_nothing(
    tmp_path: Path,
) -> None:
    draft = [
        TranscriptSegment(id="d1", timestamp_sec=1.0, speaker="Amal", track="remote", text="draft")
    ]
    transcriber = FakeTranscriber({}, fail={"r0.flac"})
    layout = {"remote_upload": [("r0.flac", 0.0, 10.0)]}
    result = make_pipeline(transcriber, layout).run(
        remote=TrackRecording(tmp_path / "remote_upload"),
        local=None,
        local_speaker_name="Dilan",
        intervals=[],
        vocabulary=[],
        title="t",
        workdir=tmp_path,
        draft_transcript=draft,
    )
    assert [s.text for s in result.segments] == ["draft"]
    assert any("live draft" in w for w in result.warnings)


def test_reconciles_recorded_audio_and_live_draft_with_llm(tmp_path: Path) -> None:
    class ReconcileGenerator:
        prompts: list[str] = []

        def __call__[T: BaseModel](self, *, system: str, prompt: str, schema: type[T]) -> T:
            self.prompts.append(prompt)
            if schema is _ReconciliationBatch:
                return schema.model_validate(
                    {
                        "groups": [
                            {
                                "source_ids": ["audio:seg-00001", "live:live-remote-1"],
                                "text": "Let's review the agenda.",
                            },
                            {
                                "source_ids": ["live:live-remote-2"],
                                "text": "we should send the notes tomorrow",
                            },
                        ]
                    }
                )
            if schema is _EditBatch:
                return schema.model_validate(
                    {
                        "edits": [
                            {
                                "id": "live-remote-2",
                                "text": "We should send the notes tomorrow.",
                            }
                        ]
                    }
                )
            return schema()

    generator = ReconcileGenerator()
    transcriber = FakeTranscriber(
        {"r0.flac": [seg("spk_1", 1.0, 3.0, "review agenda")]}
    )
    live_draft = [
        TranscriptSegment(
            id="live-remote-1",
            timestamp_sec=1.5,
            end_sec=3.0,
            speaker="Unknown",
            track="remote",
            text="let's review the agenda",
        ),
        TranscriptSegment(
            id="live-remote-2",
            timestamp_sec=8.0,
            end_sec=10.0,
            speaker="Amal",
            track="remote",
            text="we should send the notes tomorrow",
        ),
    ]
    layout = {"remote_upload": [("r0.flac", 0.0, 10.0)]}

    result = make_pipeline(transcriber, layout, generator).run(
        remote=TrackRecording(tmp_path / "remote_upload"),
        local=None,
        local_speaker_name="Dilan",
        intervals=[],
        vocabulary=[],
        title="t",
        workdir=tmp_path,
        draft_transcript=live_draft,
    )

    assert len(result.segments) == 2
    assert result.segments[0].id == "seg-00001"
    assert result.segments[0].text == "Let's review the agenda."
    assert result.segments[0].speaker == "Speaker 1"
    assert result.segments[1].id == "live-remote-2"
    assert result.segments[1].text == "We should send the notes tomorrow."
    assert "audio:seg-00001" in generator.prompts[0]
    assert "live:live-remote-1" in generator.prompts[0]


def test_invalid_reconciliation_retains_both_source_segments(tmp_path: Path) -> None:
    transcriber = FakeTranscriber(
        {"r0.flac": [seg("spk_1", 1.0, 3.0, "recorded words")]}
    )
    draft = [
        TranscriptSegment(
            id="live-remote-1",
            timestamp_sec=1.5,
            speaker="Unknown",
            track="remote",
            text="live words",
        )
    ]
    layout = {"remote_upload": [("r0.flac", 0.0, 10.0)]}
    result = make_pipeline(transcriber, layout).run(
        remote=TrackRecording(tmp_path / "remote_upload"),
        local=None,
        local_speaker_name="Dilan",
        intervals=[],
        vocabulary=[],
        title="t",
        workdir=tmp_path,
        draft_transcript=draft,
    )

    assert {segment.text for segment in result.segments} == {"recorded words", "live words"}
    assert any("both source segments were retained" in warning for warning in result.warnings)


def test_consolidation_runs_on_fused_transcript_and_speakers_survive(tmp_path: Path) -> None:
    class FixingGenerator:
        def __call__[T: BaseModel](self, *, system: str, prompt: str, schema: type[T]) -> T:
            assert "seg-00001" in prompt
            return _EditBatch(edits=[_SegmentEdit(id="seg-00001", text="Hello, team.")])  # type: ignore[return-value]

    transcriber = FakeTranscriber({"l0.flac": [seg("x", 0, 2, "helo team")]})
    layout = {"local_upload": [("l0.flac", 0.0, 5.0)]}
    result = make_pipeline(transcriber, layout, FixingGenerator()).run(
        remote=None,
        local=TrackRecording(tmp_path / "local_upload"),
        local_speaker_name="Dilan",
        intervals=[],
        vocabulary=["Dilan"],
        title="t",
        workdir=tmp_path,
    )
    assert result.segments[0].text == "Hello, team."
    assert result.segments[0].speaker == "Dilan" and result.edited == 1


def test_unattributed_speakers_produce_a_warning(tmp_path: Path) -> None:
    transcriber = FakeTranscriber({"r0.flac": [seg("spk_1", 0, 5, "who am i")]})
    layout = {"remote_upload": [("r0.flac", 0.0, 10.0)]}
    result = make_pipeline(transcriber, layout).run(
        remote=TrackRecording(tmp_path / "remote_upload"),
        local=None,
        local_speaker_name="Dilan",
        intervals=[],
        vocabulary=[],
        title="t",
        workdir=tmp_path,
    )
    assert result.segments[0].speaker == "Speaker 1"
    assert any("Speaker N" in w for w in result.warnings)


# ------------------------------------------------------------------ response parser


def part(text: str, label: str, start: str | None, end: str | None, words=None):
    return types.Part(
        audio_transcription=types.Transcription(
            text=text, speaker_label=label, start_offset=start, end_offset=end, words=words
        )
    )


def test_parser_reads_segment_offsets_and_duration_strings() -> None:
    response = SimpleNamespace(
        parts=[part("hello", "spk_1", "1.5s", "3.25s"), part("hi", "spk_2", "4s", "5s")]
    )
    parsed = parse_transcription_response(response)
    assert [(s.label, s.start_sec, s.end_sec, s.text) for s in parsed] == [
        ("spk_1", 1.5, 3.25, "hello"),
        ("spk_2", 4.0, 5.0, "hi"),
    ]


def test_parser_falls_back_to_word_offsets() -> None:
    words = [
        types.WordInfo(word="a", start_offset="2s", end_offset="2.5s"),
        types.WordInfo(word="b", start_offset="2.6s", end_offset="3.4s"),
    ]
    parsed = parse_transcription_response(
        SimpleNamespace(parts=[part("a b", "spk_1", None, None, words)])
    )
    assert (parsed[0].start_sec, parsed[0].end_sec) == (2.0, 3.4)


def test_parser_fails_loudly_without_any_timestamps() -> None:
    with pytest.raises(TranscriptionError, match="no segment timestamps"):
        parse_transcription_response(SimpleNamespace(parts=[part("hi", "spk_1", None, None)]))


def test_parser_skips_empty_text_and_sorts_by_time() -> None:
    response = SimpleNamespace(
        parts=[part("later", "a", "9s", "10s"), part("  ", "a", "1s", "2s"),
               part("earlier", "b", "3s", "4s")]
    )
    assert [s.text for s in parse_transcription_response(response)] == ["earlier", "later"]


def test_parser_keeps_stray_characters_but_drops_fully_foreign_utterances() -> None:
    # Real output from the API: stray non-Sinhala characters inside Sinhala words.
    garbled = "ගුඩ් මෝണිං හැමෝටම. කොහomද ඔയාලට?"
    response = SimpleNamespace(
        parts=[part(garbled, "spk:0", "0s", "3s"), part("வணக்கம் நண்பர்களே", "spk:1", "3s", "4s")]
    )
    parsed = parse_transcription_response(response)
    assert [s.text for s in parsed] == [garbled]  # kept verbatim, not mangled


def test_parser_handles_the_real_diarization_with_words_payload() -> None:
    # First part exactly as returned by gemini-3.5-transcribe (v1beta) with diarization and
    # word timestamps: no segment offsets, only per-word "0.600s"-style offsets.
    real = types.Transcription.model_validate(
        {
            "text": "ගුඩ් මෝണിං හැමෝටම. කොහోමද ඔയාලට?",
            "speaker_label": "spk:0",
            "words": [
                {"word": "ගුඩ්", "start_offset": "0.600s", "end_offset": "0.900s"},
                {"word": "මෝണිං", "start_offset": "0.900s", "end_offset": "1.300s"},
                {"word": "හැමෝටම.", "start_offset": "1.300s", "end_offset": "2.400s"},
                {"word": "කොහోමද", "start_offset": "2.500s", "end_offset": "3s"},
                {"word": "ඔයාලට?", "start_offset": "3s", "end_offset": "3.700s"},
            ],
        }
    )
    parsed = parse_transcription_response(
        SimpleNamespace(parts=[types.Part(audio_transcription=real)])
    )
    assert len(parsed) == 1
    assert (parsed[0].label, parsed[0].start_sec, parsed[0].end_sec) == ("spk:0", 0.6, 3.7)


def test_parser_explains_how_to_fix_diarization_without_word_timestamps() -> None:
    # Real shape of a diarization-only response: text and label, no times at all.
    only_label = types.Part(
        audio_transcription=types.Transcription(text="hello there", speaker_label="spk:0")
    )
    with pytest.raises(TranscriptionError, match="word timestamps"):
        parse_transcription_response(SimpleNamespace(parts=[only_label]))
