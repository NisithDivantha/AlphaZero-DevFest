"""One live-caption session: two audio channels, speaker names, persistence.

Sits between the WebSocket endpoint and the per-channel streams:

* the **local** channel (your microphone) is always attributed to the local user;
* the **remote** channel (the Meet tab mix) has no diarization live, so speakers come from the
  DOM "who is lit" timeline for the caption's time window (several names during overlap);
* **final** captions are saved as draft transcript segments, which feed the in-meeting
  facilitator and act as the fallback if the post-meeting transcription fails.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import uuid4

from app.models.schemas import TranscriptSegment
from app.services.fusion import resolve_speakers_in_window
from app.services.live_captions import (
    CaptionEvent,
    Channel,
    ChannelStream,
    ConnectionState,
    LiveConfig,
    LiveEngine,
)
from app.services.session_store import MeetingSession, SessionStore

logger = logging.getLogger(__name__)

SendJson = Callable[[dict[str, Any]], Awaitable[None]]
CHANNELS: tuple[Channel, ...] = ("local", "remote")
UNKNOWN_REMOTE_SPEAKER = "Unknown"


class CaptionSessionError(RuntimeError):
    """Raised for misuse of a caption session (for example audio before ``start``)."""


class CaptionSession:
    """Coordinates live captions for one WebSocket connection."""

    def __init__(
        self,
        *,
        meeting: MeetingSession,
        engine: LiveEngine,
        store: SessionStore,
        send: SendJson,
        cfg: LiveConfig | None = None,
    ) -> None:
        self._meeting = meeting
        self._engine = engine
        self._store = store
        self._send = send
        self._cfg = cfg or LiveConfig()
        # Captions restart their numbering per connection, so ids carry a unique prefix.
        self._prefix = uuid4().hex[:6]
        self._streams: dict[Channel, ChannelStream] = {}

    @property
    def started(self) -> bool:
        return bool(self._streams)

    def vocabulary(self) -> list[str]:
        """User-supplied custom vocabulary keywords for live ASR.

        Participant names are intentionally excluded here: passing participant names into
        live ``custom_vocabulary`` causes ``gemini-3.5-transcribe-live`` to hallucinate those
        names during silence or unclear speech. Names are still passed to post-meeting
        consolidation where the reasoning model repairs spellings in context.
        """
        terms = self._meeting.keywords
        return [t.strip()[:60] for t in dict.fromkeys(terms) if t.strip()]

    async def start(self, *, local_offset_sec: float, remote_offset_sec: float) -> None:
        """Open both channels; offsets are the session time of each channel's first sample."""
        if self.started:
            raise CaptionSessionError("Caption session already started")
        offsets = {"local": local_offset_sec, "remote": remote_offset_sec}
        vocabulary = self.vocabulary()
        for channel in CHANNELS:
            stream = ChannelStream(
                channel, self._engine, vocabulary, offsets[channel],
                self._on_caption, self._on_status, self._cfg,
            )
            self._streams[channel] = stream
            stream.start()
        await self._safe_send({"type": "ready"})

    def push_audio(self, channel: Channel, pcm: bytes) -> None:
        if not self.started:
            raise CaptionSessionError("Send a 'start' message before audio")
        self._streams[channel].push_audio(pcm)

    async def stop(self) -> None:
        """Finish both channels (flushing pending captions) concurrently."""
        streams = list(self._streams.values())
        if streams:
            await asyncio.gather(*(s.stop() for s in streams), return_exceptions=True)

    # ------------------------------------------------------------------ callbacks

    async def _on_status(self, channel: Channel, state: ConnectionState) -> None:
        await self._safe_send({"type": "status", "channel": channel, "state": state})

    async def _on_caption(self, event: CaptionEvent) -> None:
        speakers, overlap = await self._resolve_speakers(event)
        if event.final:
            await asyncio.to_thread(self._persist, event, speakers, overlap)
        await self._safe_send(
            {
                "type": "caption",
                "channel": event.channel,
                "utterance_id": f"{self._prefix}-{event.utterance_id}",
                "text": event.text,
                "final": event.final,
                "start_sec": event.start_sec,
                "end_sec": event.end_sec,
                "speakers": speakers,
                "is_overlap": overlap,
            }
        )

    async def _resolve_speakers(self, event: CaptionEvent) -> tuple[list[str], bool]:
        local_name = self._meeting.local_speaker_name
        if event.channel == "local":
            return [local_name], False
        intervals = await asyncio.to_thread(
            self._store.get_intervals_for_window,
            self._meeting.session_id, event.start_sec, event.end_sec, 0.0,
        )
        speakers, overlap = resolve_speakers_in_window(
            intervals, event.start_sec, event.end_sec, exclude=[local_name]
        )
        if not speakers:
            # During screen sharing Meet may hide remote tile highlights; in a 1-on-1 call
            # with a single known remote participant, attribute to them instead of "Remote".
            fresh = await asyncio.to_thread(self._store.get_session, self._meeting.session_id)
            participants = fresh.participants if fresh is not None else self._meeting.participants
            excluded = {local_name.strip().casefold(), "you", "remote", "unknown"}
            remotes = [
                p.strip()
                for p in participants
                if p.strip() and p.strip().casefold() not in excluded
            ]
            if len(remotes) == 1:
                return [remotes[0]], False
        return speakers, overlap

    def _persist(self, event: CaptionEvent, speakers: list[str], overlap: bool) -> None:
        fallback = (
            self._meeting.local_speaker_name if event.channel == "local" else UNKNOWN_REMOTE_SPEAKER
        )
        segment = TranscriptSegment(
            id=f"live-{self._prefix}-{event.utterance_id}",
            timestamp_sec=event.start_sec,
            end_sec=event.end_sec,
            speaker=" + ".join(speakers) if speakers else fallback,
            track=event.channel,
            text=event.text,
            is_overlap=overlap,
            overlap_speakers=speakers if overlap else [],
            speaker_source="local-track" if event.channel == "local" else (
                "dom-only" if speakers else None
            ),
        )
        self._store.add_transcript_segments(self._meeting.session_id, [segment])

    async def _safe_send(self, payload: dict[str, Any]) -> None:
        """Send to the client; a vanished client must never break the audio pipeline."""
        try:
            await self._send(payload)
        except Exception:
            logger.debug("Dropping %s message: client is gone", payload.get("type"))
