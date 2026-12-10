"""SQLite-backed meeting session storage.

``MeetingSession`` carries only metadata and counts. Transcript segments and DOM speaker
intervals can be large (an hour of speaker events), so they are read through explicit
methods instead of being loaded on every request.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import uuid4

from app.models.schemas import (
    AgendaItem,
    FacilitatorPulse,
    SpeakerInterval,
    TranscriptSegment,
)
from app.services.database import Database

_COUNT_SEGMENTS_SQL = "SELECT COUNT(*) AS n FROM transcript_segments WHERE session_id = ?"
_COUNT_INTERVALS_SQL = "SELECT COUNT(*) AS n FROM speaker_intervals WHERE session_id = ?"


@dataclass
class MeetingSession:
    """Snapshot of a meeting session's metadata and counters."""

    session_id: str
    title: str
    local_speaker_name: str
    created_at: str
    agenda: list[AgendaItem] = field(default_factory=list)
    keywords: list[str] = field(default_factory=list)
    participants: list[str] = field(default_factory=list)
    clips_received: int = 0
    total_tokens_used: int = 0
    latest_pulse: FacilitatorPulse | None = None
    total_segments: int = 0
    total_intervals: int = 0


def _dump_agenda(items: list[AgendaItem]) -> str:
    return json.dumps([m.model_dump(mode="json") for m in items], ensure_ascii=False)


def _load_agenda(raw: str) -> list[AgendaItem]:
    return [AgendaItem.model_validate(item) for item in json.loads(raw)]


def _json_list(values: list[str]) -> str:
    return json.dumps(values, ensure_ascii=False)


class SessionStore:
    """Persistent store for meeting sessions, transcripts and DOM speaker intervals."""

    def __init__(self, db: Database) -> None:
        self._db = db

    # ------------------------------------------------------------------ sessions

    def create_session(
        self,
        *,
        title: str = "Google Meet Session",
        agenda_topics: list[str] | None = None,
        keywords: list[str] | None = None,
        local_speaker_name: str = "You",
    ) -> MeetingSession:
        """Create and persist a new meeting session."""
        session_id = uuid4().hex[:12]
        topics = [t.strip() for t in (agenda_topics or []) if t.strip()]
        agenda = [
            AgendaItem(id=f"ag-{idx + 1}", topic=topic, covered=False, notes=None)
            for idx, topic in enumerate(topics)
        ]
        cleaned_keywords = [kw.strip() for kw in (keywords or []) if kw.strip()]
        created_at = datetime.now(UTC).isoformat()
        resolved_title = title.strip() or "Google Meet Session"
        resolved_name = local_speaker_name.strip() or "You"
        with self._db.transaction() as conn:
            conn.execute(
                "INSERT INTO sessions (session_id, title, local_speaker_name, created_at,"
                " agenda_json, keywords_json) VALUES (?, ?, ?, ?, ?, ?)",
                (
                    session_id, resolved_title, resolved_name, created_at,
                    _dump_agenda(agenda), _json_list(cleaned_keywords),
                ),
            )
        return MeetingSession(
            session_id=session_id,
            title=resolved_title,
            local_speaker_name=resolved_name,
            created_at=created_at,
            agenda=agenda,
            keywords=cleaned_keywords,
        )

    def get_session(self, session_id: str) -> MeetingSession | None:
        """Retrieve session metadata and counters, or None if it does not exist."""
        with self._db.connect() as conn:
            return self._load(conn, session_id)

    def update_setup(
        self,
        session_id: str,
        *,
        title: str | None = None,
        agenda_topics: list[str] | None = None,
        keywords: list[str] | None = None,
        local_speaker_name: str | None = None,
    ) -> MeetingSession | None:
        """Update title, agenda or keywords without losing agenda coverage state."""
        with self._db.transaction() as conn:
            session = self._load(conn, session_id)
            if session is None:
                return None

            if title is not None and title.strip():
                session.title = title.strip()
            if local_speaker_name is not None and local_speaker_name.strip():
                session.local_speaker_name = local_speaker_name.strip()
            if keywords is not None:
                session.keywords = [kw.strip() for kw in keywords if kw.strip()]
            if agenda_topics is not None:
                session.agenda = self._merge_agenda(session.agenda, agenda_topics)

            conn.execute(
                "UPDATE sessions SET title = ?, local_speaker_name = ?, keywords_json = ?,"
                " agenda_json = ? WHERE session_id = ?",
                (
                    session.title, session.local_speaker_name,
                    _json_list(session.keywords), _dump_agenda(session.agenda), session_id,
                ),
            )
            return session

    @staticmethod
    def _merge_agenda(existing: list[AgendaItem], topics: list[str]) -> list[AgendaItem]:
        by_topic = {item.topic.lower(): item for item in existing}
        merged: list[AgendaItem] = []
        for idx, raw_topic in enumerate(topics):
            topic = raw_topic.strip()
            if not topic:
                continue
            prior = by_topic.get(topic.lower())
            merged.append(
                prior
                or AgendaItem(
                    id=f"ag-{idx + 1}-{uuid4().hex[:4]}", topic=topic, covered=False, notes=None
                )
            )
        return merged

    def update_pulse(self, session_id: str, pulse: FacilitatorPulse) -> None:
        """Persist the latest FacilitatorPulse and sync covered agenda items."""
        with self._db.transaction() as conn:
            if pulse.agenda_updates:
                conn.execute(
                    "UPDATE sessions SET latest_pulse_json = ?, agenda_json = ?"
                    " WHERE session_id = ?",
                    (pulse.model_dump_json(), _dump_agenda(pulse.agenda_updates), session_id),
                )
            else:
                conn.execute(
                    "UPDATE sessions SET latest_pulse_json = ? WHERE session_id = ?",
                    (pulse.model_dump_json(), session_id),
                )

    def record_clip(self, session_id: str) -> int:
        """Count a received live-caption audio clip and return the new total."""
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE sessions SET clips_received = clips_received + 1 WHERE session_id = ?",
                (session_id,),
            )
            row = conn.execute(
                "SELECT clips_received FROM sessions WHERE session_id = ?", (session_id,)
            ).fetchone()
        return int(row["clips_received"]) if row else 0

    def add_tokens(self, session_id: str, tokens: int) -> int:
        """Add to the session's token counter and return the new total."""
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE sessions SET total_tokens_used = total_tokens_used + ?"
                " WHERE session_id = ?",
                (tokens, session_id),
            )
            row = conn.execute(
                "SELECT total_tokens_used FROM sessions WHERE session_id = ?", (session_id,)
            ).fetchone()
        return int(row["total_tokens_used"]) if row else 0

    # ------------------------------------------------------------ speaker intervals

    def add_speaker_intervals(
        self,
        session_id: str,
        intervals: list[SpeakerInterval],
        local_speaker_name: str | None = None,
        participants: list[str] | None = None,
    ) -> MeetingSession | None:
        """Append DOM speaker intervals and merge the participant roster."""
        with self._db.transaction() as conn:
            session = self._load(conn, session_id)
            if session is None:
                return None

            if local_speaker_name and local_speaker_name.strip():
                session.local_speaker_name = local_speaker_name.strip()
            if participants:
                cleaned = [p.strip() for p in participants if p.strip()]
                session.participants = list(dict.fromkeys([*session.participants, *cleaned]))
            conn.execute(
                "UPDATE sessions SET local_speaker_name = ?, participants_json = ?"
                " WHERE session_id = ?",
                (session.local_speaker_name, _json_list(session.participants), session_id),
            )
            conn.executemany(
                "INSERT INTO speaker_intervals (session_id, start_sec, end_sec, payload_json)"
                " VALUES (?, ?, ?, ?)",
                [(session_id, iv.start_sec, iv.end_sec, iv.model_dump_json()) for iv in intervals],
            )
            session.total_intervals += len(intervals)
            return session

    def get_speaker_intervals(self, session_id: str) -> list[SpeakerInterval]:
        """All DOM speaker intervals for a session, ordered chronologically."""
        with self._db.connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM speaker_intervals WHERE session_id = ?"
                " ORDER BY start_sec, end_sec, id",
                (session_id,),
            ).fetchall()
        return [SpeakerInterval.model_validate_json(r["payload_json"]) for r in rows]

    def get_intervals_for_window(
        self,
        session_id: str,
        start_sec: float,
        end_sec: float,
        pad_sec: float = 1.5,
    ) -> list[SpeakerInterval]:
        """DOM speaker intervals intersecting a chunk's time window (with padding)."""
        window_start = max(0.0, start_sec - pad_sec)
        window_end = end_sec + pad_sec
        with self._db.connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM speaker_intervals"
                " WHERE session_id = ? AND end_sec >= ? AND start_sec <= ?"
                " ORDER BY start_sec, end_sec, id",
                (session_id, window_start, window_end),
            ).fetchall()
        return [SpeakerInterval.model_validate_json(r["payload_json"]) for r in rows]

    # ------------------------------------------------------------------ transcript

    def get_transcript(self, session_id: str) -> list[TranscriptSegment]:
        """The full transcript in chronological order."""
        with self._db.connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM transcript_segments WHERE session_id = ?"
                " ORDER BY timestamp_sec, track, segment_id",
                (session_id,),
            ).fetchall()
        return [TranscriptSegment.model_validate_json(r["payload_json"]) for r in rows]

    def get_recent_context(self, session_id: str, limit: int = 2) -> list[TranscriptSegment]:
        """The latest transcript segments (oldest first) for continuity context."""
        with self._db.connect() as conn:
            rows = conn.execute(
                "SELECT payload_json FROM transcript_segments WHERE session_id = ?"
                " ORDER BY timestamp_sec DESC, track DESC, segment_id DESC LIMIT ?",
                (session_id, limit),
            ).fetchall()
        return [TranscriptSegment.model_validate_json(r["payload_json"]) for r in reversed(rows)]

    def count_segments(self, session_id: str) -> int:
        with self._db.connect() as conn:
            return int(conn.execute(_COUNT_SEGMENTS_SQL, (session_id,)).fetchone()["n"])

    def add_transcript_segments(
        self, session_id: str, segments: list[TranscriptSegment]
    ) -> list[TranscriptSegment]:
        """Insert new segments; blank text and already-known ids are skipped."""
        accepted: list[TranscriptSegment] = []
        with self._db.transaction() as conn:
            for seg in segments:
                if not seg.text.strip():
                    continue
                cursor = conn.execute(
                    "INSERT OR IGNORE INTO transcript_segments"
                    " (session_id, segment_id, timestamp_sec, track, payload_json)"
                    " VALUES (?, ?, ?, ?, ?)",
                    (session_id, seg.id, seg.timestamp_sec, seg.track, seg.model_dump_json()),
                )
                if cursor.rowcount:
                    accepted.append(seg)
        return accepted

    def replace_transcript(self, session_id: str, segments: list[TranscriptSegment]) -> None:
        """Atomically replace the whole transcript (used by the final pipeline)."""
        with self._db.transaction() as conn:
            conn.execute("DELETE FROM transcript_segments WHERE session_id = ?", (session_id,))
            conn.executemany(
                "INSERT OR REPLACE INTO transcript_segments"
                " (session_id, segment_id, timestamp_sec, track, payload_json)"
                " VALUES (?, ?, ?, ?, ?)",
                [
                    (session_id, s.id, s.timestamp_sec, s.track, s.model_dump_json())
                    for s in segments
                ],
            )

    # ------------------------------------------------------------------ internals

    @staticmethod
    def _load(conn: sqlite3.Connection, session_id: str) -> MeetingSession | None:
        row = conn.execute(
            "SELECT * FROM sessions WHERE session_id = ?", (session_id,)
        ).fetchone()
        if row is None:
            return None
        pulse_raw = row["latest_pulse_json"]
        return MeetingSession(
            session_id=row["session_id"],
            title=row["title"],
            local_speaker_name=row["local_speaker_name"],
            created_at=row["created_at"],
            agenda=_load_agenda(row["agenda_json"]),
            keywords=json.loads(row["keywords_json"]),
            participants=json.loads(row["participants_json"]),
            clips_received=row["clips_received"],
            total_tokens_used=row["total_tokens_used"],
            latest_pulse=FacilitatorPulse.model_validate_json(pulse_raw) if pulse_raw else None,
            total_segments=int(conn.execute(_COUNT_SEGMENTS_SQL, (session_id,)).fetchone()["n"]),
            total_intervals=int(conn.execute(_COUNT_INTERVALS_SQL, (session_id,)).fetchone()["n"]),
        )
