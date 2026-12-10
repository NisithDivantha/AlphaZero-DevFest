"""Unit tests for deterministic diarization x DOM speaker fusion."""

from __future__ import annotations

from app.models.schemas import SpeakerInterval
from app.services.fusion import (
    DiarizedSegment,
    FusionConfig,
    SpeakerNamer,
    assign_ids,
    attribute_remote_chunk,
    local_track_segments,
    merge_adjacent,
    merge_tracks,
    normalize_dom,
    resolve_speakers_in_window,
)


def iv(start: float, end: float, *names: str) -> SpeakerInterval:
    return SpeakerInterval(
        start_sec=start, end_sec=end, speakers=list(names), is_overlap=len(names) > 1
    )


def seg(label: str, start: float, end: float, text: str = "hello") -> DiarizedSegment:
    return DiarizedSegment(label=label, start_sec=start, end_sec=end, text=text)


def test_normalize_dom_excludes_local_user_and_clips_overlaps() -> None:
    spans = normalize_dom(
        [iv(0, 10, "Kasun", "Nimal"), iv(8, 12, "Nimal"), iv(12, 14, "Nimal"), iv(14, 15, "You")],
        exclude_names=["Kasun"],
    )
    assert [(s.start_sec, s.end_sec, set(s.names)) for s in spans] == [
        (0, 10, {"Nimal"}),
        (10, 12, {"Nimal"}),
        (12, 14, {"Nimal"}),
    ]


def test_labels_map_to_names_using_only_solo_windows() -> None:
    dom = normalize_dom([iv(0, 20, "Amal"), iv(20, 40, "Bimal"), iv(40, 50, "Amal", "Bimal")])
    segments = [seg("spk_1", 1, 19), seg("spk_2", 21, 39), seg("spk_1", 41, 49)]

    out, diag = attribute_remote_chunk(segments, dom, namer=SpeakerNamer())

    assert [s.speaker for s in out] == ["Amal", "Bimal", "Amal"]
    assert diag.mappings["spk_1"].name == "Amal"
    assert diag.mappings["spk_2"].name == "Bimal"
    assert all(s.speaker_source == "fused" for s in out)
    # Third segment sits in a two-tile window: resolved by label, flagged as overlap.
    assert out[2].is_overlap and out[2].overlap_speakers == ["Amal", "Bimal"]
    assert not out[0].is_overlap


def test_over_split_labels_can_map_to_same_name() -> None:
    dom = normalize_dom([iv(0, 30, "Amal")])
    out, _ = attribute_remote_chunk(
        [seg("spk_1", 1, 10), seg("spk_2", 12, 25)], dom, namer=SpeakerNamer()
    )
    assert {s.speaker for s in out} == {"Amal"}


def test_mixed_label_stays_unmapped_instead_of_guessing() -> None:
    dom = normalize_dom([iv(0, 10, "Amal"), iv(10, 20, "Bimal")])
    out, diag = attribute_remote_chunk([seg("spk_1", 0, 20)], dom, namer=SpeakerNamer())

    assert diag.mappings["spk_1"].name is None  # purity 0.5 < 0.7
    assert out[0].speaker == "Speaker 1"
    assert out[0].speaker_source == "diarization-only"


def test_insufficient_evidence_stays_unmapped() -> None:
    dom = normalize_dom([iv(0, 1.5, "Amal")])
    _, diag = attribute_remote_chunk([seg("spk_1", 0, 1.5)], dom, namer=SpeakerNamer())
    assert diag.mappings["spk_1"].name is None


def test_unmapped_label_falls_back_to_dom_only_when_coverage_is_high() -> None:
    dom = normalize_dom([iv(0, 2, "Amal")])
    out, _ = attribute_remote_chunk([seg("spk_9", 0, 2)], dom, namer=SpeakerNamer())
    assert out[0].speaker == "Amal"
    assert out[0].speaker_source == "dom-only"


def test_dom_contradiction_lowers_confidence_but_keeps_acoustic_mapping() -> None:
    dom = normalize_dom([iv(0, 20, "Amal"), iv(20, 30, "Bimal")])
    out, _ = attribute_remote_chunk(
        [seg("spk_1", 1, 19), seg("spk_1", 21, 23)], dom, namer=SpeakerNamer()
    )
    assert out[0].speaker == out[1].speaker == "Amal"
    assert out[1].confidence is not None and out[0].confidence is not None
    assert out[1].confidence < out[0].confidence


def test_dom_lag_is_estimated_and_corrects_attribution() -> None:
    # DOM highlights trail the audio by 1.0s. Without lag correction each segment would
    # straddle two tiles; with it, labels map cleanly.
    lag = 1.0
    dom = normalize_dom(
        [iv(0 + lag, 10 + lag, "Amal"), iv(10 + lag, 20 + lag, "Bimal")]
        + [iv(20 + lag, 30 + lag, "Amal"), iv(30 + lag, 40 + lag, "Bimal")]
    )
    segments = [seg("a", 0, 10), seg("b", 10, 20), seg("a", 20, 30), seg("b", 30, 40)]
    out, diag = attribute_remote_chunk(segments, dom, namer=SpeakerNamer())

    assert diag.dom_lag_sec == lag
    assert [s.speaker for s in out] == ["Amal", "Bimal", "Amal", "Bimal"]


def test_no_lag_applied_when_it_does_not_help() -> None:
    dom = normalize_dom([iv(0, 10, "Amal"), iv(10, 20, "Bimal")])
    _, diag = attribute_remote_chunk(
        [seg("a", 0, 10), seg("b", 10, 20)], dom, namer=SpeakerNamer()
    )
    assert diag.dom_lag_sec == 0.0


def test_empty_inputs_are_safe() -> None:
    out, diag = attribute_remote_chunk([], [], namer=SpeakerNamer())
    assert out == [] and diag.dom_lag_sec == 0.0


def test_speaker_namer_is_stable_across_calls() -> None:
    namer = SpeakerNamer()
    assert namer.name_for("c0:a") == "Speaker 1"
    assert namer.name_for("c0:b") == "Speaker 2"
    assert namer.name_for("c0:a") == "Speaker 1"


def test_merge_tracks_flags_local_remote_overlap_and_orders_chronologically() -> None:
    dom = normalize_dom([iv(0, 30, "Amal")])
    remote, _ = attribute_remote_chunk(
        [seg("a", 0, 10, "remote one"), seg("a", 20, 25, "remote two")], dom, namer=SpeakerNamer()
    )
    local = local_track_segments([seg("l", 8, 12, "local talk")], "Dilan")

    merged = merge_tracks(remote, local)

    assert [s.text for s in merged] == ["remote one", "local talk", "remote two"]
    assert merged[0].is_overlap and merged[0].overlap_speakers == ["Amal", "Dilan"]
    assert merged[1].is_overlap and merged[1].overlap_speakers == ["Amal", "Dilan"]
    assert not merged[2].is_overlap


def test_merge_adjacent_joins_same_speaker_but_not_across_overlap_or_gap() -> None:
    dom = normalize_dom([iv(0, 100, "Amal")])
    remote, _ = attribute_remote_chunk(
        [seg("a", 0, 5, "one"), seg("a", 5.5, 9, "two"), seg("a", 30, 35, "later")],
        dom,
        namer=SpeakerNamer(),
    )
    merged = merge_adjacent(remote, FusionConfig(merge_gap_sec=1.2))

    assert [s.text for s in merged] == ["one two", "later"]
    assert merged[0].end_sec == 9


def test_assign_ids_are_sequential() -> None:
    local = local_track_segments([seg("l", 0, 1), seg("l", 2, 3)], "Dilan")
    assert [s.id for s in assign_ids(local)] == ["seg-00001", "seg-00002"]


def test_resolve_speakers_in_window_orders_by_presence_and_flags_overlap() -> None:
    intervals = [iv(0, 6, "Amal"), iv(6, 8, "Amal", "Bimal"), iv(8, 9, "Bimal")]
    names, overlap = resolve_speakers_in_window(intervals, 0, 9)
    assert names == ["Amal", "Bimal"] and overlap is True

    names, overlap = resolve_speakers_in_window(intervals, 0, 5)
    assert names == ["Amal"] and overlap is False


def test_resolve_speakers_excludes_local_user_and_handles_gaps() -> None:
    intervals = [iv(0, 10, "Dilan", "Amal")]
    assert resolve_speakers_in_window(intervals, 0, 10, exclude=["Dilan"]) == (["Amal"], False)
    assert resolve_speakers_in_window(intervals, 20, 30) == ([], False)
    assert resolve_speakers_in_window([], 0, 5) == ([], False)


def test_resolve_speakers_short_window_still_resolves() -> None:
    # A 0.4s caption fully inside one tile: threshold is capped at half the window.
    assert resolve_speakers_in_window([iv(0, 10, "Amal")], 3.0, 3.4) == (["Amal"], False)
