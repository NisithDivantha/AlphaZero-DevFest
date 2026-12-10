"""Tests for guarded LLM transcript consolidation."""

from __future__ import annotations

from pydantic import BaseModel

from app.models.schemas import TranscriptSegment
from app.services.consolidation import (
    TranscriptConsolidator,
    _EditBatch,
    _SegmentEdit,
    validate_edit,
)


def make_segments(*texts: str) -> list[TranscriptSegment]:
    return [
        TranscriptSegment(
            id=f"seg-{i:05d}", timestamp_sec=float(i), speaker="Amal", track="remote", text=text
        )
        for i, text in enumerate(texts, 1)
    ]


class ScriptedGenerator:
    """Returns pre-baked batches (or raises) in call order."""

    def __init__(self, *responses: _EditBatch | Exception) -> None:
        self._responses = list(responses)
        self.prompts: list[str] = []

    def __call__[T: BaseModel](self, *, system: str, prompt: str, schema: type[T]) -> T:
        self.prompts.append(prompt)
        response = self._responses.pop(0)
        if isinstance(response, Exception):
            raise response
        assert isinstance(response, schema)
        return response


def consolidator(gen: ScriptedGenerator, **kwargs: int) -> TranscriptConsolidator:
    return TranscriptConsolidator(gen, sleep=lambda _s: None, **kwargs)


def test_valid_edit_is_applied_and_speaker_and_time_untouched() -> None:
    segs = make_segments("we shud deploy on friday", "ok")
    gen = ScriptedGenerator(
        _EditBatch(edits=[_SegmentEdit(id="seg-00001", text="We should deploy on Friday.")])
    )
    result = consolidator(gen).consolidate(segs)

    assert result.segments[0].text == "We should deploy on Friday."
    assert result.segments[1].text == "ok"
    assert result.segments[0].speaker == "Amal" and result.segments[0].timestamp_sec == 1.0
    assert (result.edited, result.rejected) == (1, 0)


def test_edit_changing_numbers_is_rejected() -> None:
    assert validate_edit("deploy at 5 PM on the 12th", "Deploy at 6 PM on the 12th.") is None


def test_edit_translating_sinhala_to_english_is_rejected() -> None:
    assert validate_edit("අපි හෙට deploy කරමු", "We will deploy tomorrow") is None


def test_english_segment_cannot_become_sinhala() -> None:
    assert validate_edit("ok sounds good", "හරි හොඳයි") is None


def test_edit_that_rewrites_length_drastically_is_rejected() -> None:
    assert validate_edit("we should deploy on friday after review", "Deploy.") is None
    assert validate_edit("ok", "ok " * 20) is None


def test_foreign_script_hallucination_is_rejected() -> None:
    assert validate_edit("we start now", "முடிந்தது நாம் தொடங்குவோம்") is None


def test_edit_repairing_a_stray_foreign_character_is_accepted() -> None:
    stray_ya = "\u0d2f"  # Malayalam letter YA, as seen in real ASR output
    original = f"\u0d94{stray_ya}\u0dcf\u0dbd\u0da7 ok"  # Sinhala word with one stray letter
    repaired = "\u0d94\u0dba\u0dcf\u0dbd\u0da7 ok."  # intended Sinhala word, clean

    assert validate_edit(original, repaired) == repaired
    # An edit that still contains the stray character is rejected whole, never mutated.
    assert validate_edit(original, original + ".") is None


def test_noop_and_empty_edits_return_none() -> None:
    assert validate_edit("Already fine.", "Already fine.") is None
    assert validate_edit("Already fine.", "   ") is None


def test_unknown_duplicate_and_out_of_window_ids_are_rejected() -> None:
    segs = make_segments("one two three", "four five six", "seven eight nine")
    # window_size=2 -> first window is seg 1-2; second call handles seg 3.
    gen = ScriptedGenerator(
        _EditBatch(
            edits=[
                _SegmentEdit(id="seg-99999", text="Ghost segment."),
                _SegmentEdit(id="seg-00001", text="One, two, three."),
                _SegmentEdit(id="seg-00001", text="One two three!"),
                _SegmentEdit(id="seg-00003", text="Seven, eight, nine."),
            ]
        ),
        _EditBatch(),
    )
    result = consolidator(gen, window_size=2).consolidate(segs)

    assert result.segments[0].text == "One, two, three."
    assert result.segments[2].text == "seven eight nine"
    assert (result.edited, result.rejected) == (1, 3)


def test_failed_window_keeps_original_text_and_warns_but_others_proceed() -> None:
    segs = make_segments("aaa bbb", "ccc ddd", "eee fff", "ggg hhh")
    boom = RuntimeError("503")
    gen = ScriptedGenerator(
        boom, boom, boom,  # window 1: all three attempts fail
        _EditBatch(edits=[_SegmentEdit(id="seg-00003", text="Eee, fff.")]),
    )
    result = consolidator(gen, window_size=2, attempts=3).consolidate(segs)

    assert [s.text for s in result.segments] == ["aaa bbb", "ccc ddd", "Eee, fff.", "ggg hhh"]
    assert len(result.warnings) == 1 and "seg-00001-seg-00002" in result.warnings[0]


def test_transient_failure_is_retried() -> None:
    segs = make_segments("helo wrld")
    gen = ScriptedGenerator(
        RuntimeError("429"), _EditBatch(edits=[_SegmentEdit(id="seg-00001", text="Hello world")])
    )
    result = consolidator(gen).consolidate(segs)
    assert result.segments[0].text == "Hello world" and not result.warnings


def test_context_from_previous_window_uses_already_corrected_text() -> None:
    segs = make_segments("aaa bbb", "ccc ddd", "eee fff")
    gen = ScriptedGenerator(
        _EditBatch(edits=[_SegmentEdit(id="seg-00002", text="Ccc, ddd.")]), _EditBatch()
    )
    consolidator(gen, window_size=2, context_size=2).consolidate(segs)
    assert "Ccc, ddd." in gen.prompts[1].split("Segments to edit:")[0]


def test_empty_transcript_makes_no_llm_calls() -> None:
    gen = ScriptedGenerator()
    result = consolidator(gen).consolidate([])
    assert result.segments == [] and gen.prompts == []


def test_reconciled_text_cannot_invent_numbers_or_translate() -> None:
    assert not TranscriptConsolidator._valid_merged_text(
        "deploy at 5 PM, deploy at 5 PM", ["deploy at 5 PM", "deploy at five PM"]
    )
    assert not TranscriptConsolidator._valid_merged_text(
        "හෙට deploy කරන්න", ["deploy tomorrow", "deploy tomorrow"]
    )
