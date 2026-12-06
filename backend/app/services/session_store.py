"""In-memory meeting session manager for dual-stream transcription and facilitator state."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from uuid import uuid4

from app.models.schemas import (
    AgendaItem,
    FacilitatorPulse,
    SpeakerInterval,
    TrackType,
    TranscriptSegment,
)


@dataclass
class StoredAudioChunk:
    """Raw audio chunk retained for post-meeting finalization."""

    track: TrackType
    chunk_start_sec: float
    mime_type: str
    data: bytes


@dataclass
class MeetingSession:
    """In-memory state for a single live or demo meeting session."""

    session_id: str
    title: str
    local_speaker_name: str
    created_at: str
    agenda: list[AgendaItem] = field(default_factory=list)
    keywords: list[str] = field(default_factory=list)
    participants: list[str] = field(default_factory=list)
    transcript: list[TranscriptSegment] = field(default_factory=list)
    speaker_intervals: list[SpeakerInterval] = field(default_factory=list)
    audio_chunks: list[StoredAudioChunk] = field(default_factory=list)
    total_tokens_used: int = 0
    latest_pulse: FacilitatorPulse | None = None


class SessionStore:
    """Thread-safe-friendly in-memory store for active meeting sessions."""

    def __init__(self) -> None:
        self._sessions: dict[str, MeetingSession] = {}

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
        cleaned_topics = [topic.strip() for topic in (agenda_topics or []) if topic.strip()]
        agenda_items = [
            AgendaItem(id=f"ag-{idx + 1}", topic=topic, covered=False, notes=None)
            for idx, topic in enumerate(cleaned_topics)
        ]
        cleaned_keywords = [kw.strip() for kw in (keywords or []) if kw.strip()]
        session = MeetingSession(
            session_id=session_id,
            title=title.strip() or "Google Meet Session",
            local_speaker_name=local_speaker_name.strip() or "You",
            created_at=datetime.now(UTC).isoformat(),
            agenda=agenda_items,
            keywords=cleaned_keywords,
        )
        self._sessions[session_id] = session
        return session

    def get_session(self, session_id: str) -> MeetingSession | None:
        """Retrieve an existing meeting session by ID."""
        return self._sessions.get(session_id)

    def update_setup(
        self,
        session_id: str,
        *,
        title: str | None = None,
        agenda_topics: list[str] | None = None,
        keywords: list[str] | None = None,
        local_speaker_name: str | None = None,
    ) -> MeetingSession | None:
        """Update meeting metadata, agenda items, or keywords without losing coverage state."""
        session = self._sessions.get(session_id)
        if session is None:
            return None

        if title is not None and title.strip():
            session.title = title.strip()

        if local_speaker_name is not None and local_speaker_name.strip():
            session.local_speaker_name = local_speaker_name.strip()

        if keywords is not None:
            session.keywords = [kw.strip() for kw in keywords if kw.strip()]

        if agenda_topics is not None:
            existing_by_topic = {item.topic.lower(): item for item in session.agenda}
            updated_agenda: list[AgendaItem] = []
            for idx, raw_topic in enumerate(agenda_topics):
                topic = raw_topic.strip()
                if not topic:
                    continue
                prior = existing_by_topic.get(topic.lower())
                if prior is not None:
                    updated_agenda.append(prior)
                else:
                    updated_agenda.append(
                        AgendaItem(
                            id=f"ag-{idx + 1}-{uuid4().hex[:4]}",
                            topic=topic,
                            covered=False,
                            notes=None,
                        )
                    )
            session.agenda = updated_agenda

        return session

    def add_speaker_intervals(
        self,
        session_id: str,
        intervals: list[SpeakerInterval],
        local_speaker_name: str | None = None,
        participants: list[str] | None = None,
    ) -> MeetingSession | None:
        """Append batched DOM speaker intervals sorted chronologically and track roster."""
        session = self._sessions.get(session_id)
        if session is None:
            return None

        if local_speaker_name and local_speaker_name.strip():
            session.local_speaker_name = local_speaker_name.strip()

        if participants:
            cleaned = [p.strip() for p in participants if p.strip()]
            session.participants = list(dict.fromkeys([*session.participants, *cleaned]))

        if intervals:
            session.speaker_intervals.extend(intervals)
            session.speaker_intervals.sort(key=lambda iv: (iv.start_sec, iv.end_sec))

        return session

    def get_intervals_for_window(
        self,
        session_id: str,
        start_sec: float,
        end_sec: float,
        pad_sec: float = 1.5,
    ) -> list[SpeakerInterval]:
        """Return DOM speaker intervals intersecting a chunk's time window."""
        session = self._sessions.get(session_id)
        if session is None:
            return []

        window_start = max(0.0, start_sec - pad_sec)
        window_end = end_sec + pad_sec
        return [
            iv
            for iv in session.speaker_intervals
            if iv.end_sec >= window_start and iv.start_sec <= window_end
        ]

    def get_recent_context(self, session_id: str, limit: int = 2) -> list[TranscriptSegment]:
        """Return the most recent transcript segments for continuity context."""
        session = self._sessions.get(session_id)
        if session is None or not session.transcript:
            return []
        return session.transcript[-limit:]

    def add_audio_chunk(
        self,
        session_id: str,
        *,
        track: TrackType,
        chunk_start_sec: float,
        mime_type: str,
        data: bytes,
    ) -> None:
        """Store raw audio chunk bytes for later full-session finalization."""
        session = self._sessions.get(session_id)
        if session is None or not data:
            return
        session.audio_chunks.append(
            StoredAudioChunk(
                track=track,
                chunk_start_sec=chunk_start_sec,
                mime_type=mime_type,
                data=data,
            )
        )

    def add_transcript_segments(
        self,
        session_id: str,
        segments: list[TranscriptSegment],
    ) -> list[TranscriptSegment]:
        """Merge new transcript segments chronologically into the session timeline."""
        session = self._sessions.get(session_id)
        if session is None:
            return []

        existing_ids = {seg.id for seg in session.transcript}
        accepted: list[TranscriptSegment] = []
        for seg in segments:
            if not seg.text.strip():
                continue
            if seg.id in existing_ids:
                continue
            existing_ids.add(seg.id)
            accepted.append(seg)

        if accepted:
            session.transcript.extend(accepted)
            session.transcript.sort(key=lambda seg: (seg.timestamp_sec, seg.track, seg.id))

        return accepted

    def update_pulse(self, session_id: str, pulse: FacilitatorPulse) -> None:
        """Persist the latest FacilitatorPulse and sync covered agenda items."""
        session = self._sessions.get(session_id)
        if session is None:
            return
        session.latest_pulse = pulse
        if pulse.agenda_updates:
            session.agenda = pulse.agenda_updates

    def get_combined_audio(self, session_id: str) -> tuple[bytes, str] | None:
        """Return concatenated stored remote (or local fallback) audio bytes if available."""
        session = self._sessions.get(session_id)
        if session is None or not session.audio_chunks:
            return None

        remote_chunks = sorted(
            [c for c in session.audio_chunks if c.track == "remote"],
            key=lambda c: c.chunk_start_sec,
        )
        selected = remote_chunks or sorted(
            session.audio_chunks,
            key=lambda c: c.chunk_start_sec,
        )
        mime_type = selected[0].mime_type or "audio/webm"
        return b"".join(chunk.data for chunk in selected), mime_type
