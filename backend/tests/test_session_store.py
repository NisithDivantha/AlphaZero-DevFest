"""Tests for the SQLite-backed session store."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.models.schemas import FacilitatorPulse, SpeakerInterval, TranscriptSegment
from app.services.database import Database
from app.services.session_store import SessionStore


@pytest.fixture()
def db_path(tmp_path: Path) -> Path:
    return tmp_path / "t.db"


@pytest.fixture()
def store(db_path: Path) -> SessionStore:
    return SessionStore(Database(db_path))


def seg(seg_id: str, ts: float, track: str = "remote", text: str = "hi") -> TranscriptSegment:
    return TranscriptSegment(id=seg_id, timestamp_sec=ts, speaker="A", track=track, text=text)


def iv(start: float, end: float, *names: str) -> SpeakerInterval:
    return SpeakerInterval(
        start_sec=start, end_sec=end, speakers=list(names), is_overlap=len(names) > 1
    )


def test_data_survives_reopening_the_database(db_path: Path) -> None:
    first = SessionStore(Database(db_path))
    session = first.create_session(
        title="  Sprint  ", agenda_topics=["Plan", " "], keywords=["Kandy", ""],
        local_speaker_name="Dilan",
    )
    first.add_speaker_intervals(
        session.session_id, [iv(0, 5, "Amal")], participants=["Amal", "Bimal"]
    )
    first.add_transcript_segments(session.session_id, [seg("s1", 1.0, text="අපි start කරමු")])

    reopened = SessionStore(Database(db_path)).get_session(session.session_id)

    assert reopened is not None
    assert reopened.title == "Sprint" and reopened.local_speaker_name == "Dilan"
    assert [a.topic for a in reopened.agenda] == ["Plan"]
    assert reopened.keywords == ["Kandy"] and reopened.participants == ["Amal", "Bimal"]
    assert (reopened.total_intervals, reopened.total_segments) == (1, 1)
    transcript = SessionStore(Database(db_path)).get_transcript(session.session_id)
    assert transcript[0].text == "අපි start කරමු"


def test_unknown_session_returns_none_everywhere(store: SessionStore) -> None:
    assert store.get_session("nope") is None
    assert store.update_setup("nope", title="x") is None
    assert store.add_speaker_intervals("nope", [iv(0, 1, "A")]) is None
    assert store.record_clip("nope") == 0 and store.add_tokens("nope", 5) == 0


def test_update_setup_preserves_agenda_coverage(store: SessionStore) -> None:
    session = store.create_session(agenda_topics=["Plan", "Review"])
    covered = [a.model_copy(update={"covered": a.topic == "Plan"}) for a in session.agenda]
    store.update_pulse(
        session.session_id,
        FacilitatorPulse(
            executive_summary=[], decisions=[], open_questions=[], action_items=[],
            agenda_updates=covered, language_mix="en",
        ),
    )

    updated = store.update_setup(session.session_id, agenda_topics=["plan", "Ship"], title="T")

    assert updated is not None and updated.title == "T"
    assert [(a.topic, a.covered) for a in updated.agenda] == [("Plan", True), ("Ship", False)]
    assert store.get_session(session.session_id).agenda == updated.agenda  # type: ignore[union-attr]


def test_interval_window_query_and_chronological_order(store: SessionStore) -> None:
    sid = store.create_session().session_id
    store.add_speaker_intervals(sid, [iv(50, 60, "C"), iv(0, 10, "A"), iv(20, 30, "B")])

    assert [i.speakers for i in store.get_speaker_intervals(sid)] == [["A"], ["B"], ["C"]]
    window = store.get_intervals_for_window(sid, start_sec=21, end_sec=25, pad_sec=0)
    assert [i.speakers for i in window] == [["B"]]


def test_transcript_dedupes_ids_skips_blank_and_orders(store: SessionStore) -> None:
    sid = store.create_session().session_id
    accepted = store.add_transcript_segments(
        sid, [seg("b", 2.0), seg("a", 1.0, "local"), seg("blank", 3.0, text="  ")]
    )
    again = store.add_transcript_segments(sid, [seg("a", 1.0, "local", "changed"), seg("c", 3.0)])

    assert [s.id for s in accepted] == ["b", "a"]
    assert [s.id for s in again] == ["c"]
    assert [s.id for s in store.get_transcript(sid)] == ["a", "b", "c"]
    assert [s.id for s in store.get_recent_context(sid, limit=2)] == ["b", "c"]
    assert store.count_segments(sid) == 3


def test_replace_transcript_is_atomic_and_counters_accumulate(store: SessionStore) -> None:
    sid = store.create_session().session_id
    store.add_transcript_segments(sid, [seg("old1", 1.0), seg("old2", 2.0)])

    store.replace_transcript(sid, [seg("seg-00001", 5.0, text="final")])

    assert [s.id for s in store.get_transcript(sid)] == ["seg-00001"]
    assert store.record_clip(sid) == 1 and store.record_clip(sid) == 2
    assert store.add_tokens(sid, 10) == 10 and store.add_tokens(sid, 5) == 15
