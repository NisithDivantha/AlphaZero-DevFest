"""WebSocket protocol for live captions.

Client -> server
    binary   ``[channel byte][PCM s16le mono 16 kHz]``; channel 0 = local mic, 1 = remote mix
    text     ``{"type": "start", "local_offset_sec": n, "remote_offset_sec": n}``  (first)
             ``{"type": "stop"}``  (flush pending captions, then the server closes)

Server -> client (JSON)
    ``{"type": "ready"}``
    ``{"type": "status", "channel": "...", "state": "connecting|live|reconnecting"}``
    ``{"type": "caption", "channel", "utterance_id", "text", "final", "start_sec", "end_sec",
       "speakers": [...], "is_overlap": bool}``  (interims replace earlier ones with the same id)
    ``{"type": "error", "code": "...", "message": "..."}``  (each code reported once)
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Annotated

from fastapi import WebSocket
from pydantic import Field, TypeAdapter, ValidationError

from app.models.schemas import CaptionStartMessage, CaptionStopMessage
from app.services.live_captions import BYTES_PER_SAMPLE, Channel, LiveConfig, LiveEngine
from app.services.live_session import CaptionSession, CaptionSessionError
from app.services.session_store import MeetingSession, SessionStore

logger = logging.getLogger(__name__)

CHANNEL_BY_ID: dict[int, Channel] = {0: "local", 1: "remote"}
MAX_FRAME_BYTES = 64 * 1024  # a generous bound; real frames are ~3.2 KB (100 ms)

# Cleanup tasks that outlive a cancelled handler; held here so they are not garbage collected.
_cleanup_tasks: set[asyncio.Task[None]] = set()

_CONTROL_MESSAGE = TypeAdapter(
    Annotated[CaptionStartMessage | CaptionStopMessage, Field(discriminator="type")]
)
Report = Callable[[str, str], Awaitable[None]]


async def serve_captions(
    websocket: WebSocket,
    meeting: MeetingSession,
    engine: LiveEngine,
    store: SessionStore,
    cfg: LiveConfig,
) -> None:
    """Run one captions connection until the client stops or disconnects."""
    await websocket.accept()
    session = CaptionSession(
        meeting=meeting, engine=engine, store=store, send=websocket.send_json, cfg=cfg
    )
    reported: set[str] = set()

    async def report(code: str, message: str) -> None:
        if code in reported:
            return
        reported.add(code)
        try:
            await websocket.send_json({"type": "error", "code": code, "message": message})
        except Exception:
            logger.debug("Dropping error %s: client is gone", code)

    try:
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                logger.debug("Captions client disconnected; shutting down streams")
                return
            if (frame := message.get("bytes")) is not None:
                await _on_frame(session, frame, report)
            elif (text := message.get("text")) is not None and await _on_control(
                session, text, report
            ):
                break
    finally:
        await _stop_shielded(session)
    try:
        await websocket.close()
    except Exception:
        logger.debug("Captions websocket already closed before server close", exc_info=True)


async def _on_frame(session: CaptionSession, frame: bytes, report: Report) -> None:
    if len(frame) < 1 + BYTES_PER_SAMPLE or len(frame) > MAX_FRAME_BYTES or (len(frame) - 1) % 2:
        await report("bad_frame", "Audio frames must be 1 channel byte plus 16-bit PCM samples.")
        return
    channel = CHANNEL_BY_ID.get(frame[0])
    if channel is None:
        await report("bad_channel", "Channel byte must be 0 (local) or 1 (remote).")
        return
    try:
        session.push_audio(channel, frame[1:])
    except CaptionSessionError as exc:
        await report("not_started", str(exc))


async def _on_control(session: CaptionSession, text: str, report: Report) -> bool:
    """Handle a JSON control message. Returns True when the client asked to stop."""
    try:
        control = _CONTROL_MESSAGE.validate_json(text)
    except ValidationError:
        await report("bad_message", "Expected a JSON 'start' or 'stop' message.")
        return False
    if isinstance(control, CaptionStopMessage):
        return True
    try:
        await session.start(
            local_offset_sec=control.local_offset_sec, remote_offset_sec=control.remote_offset_sec
        )
    except CaptionSessionError as exc:
        await report("already_started", str(exc))
    return False


async def _stop_shielded(session: CaptionSession) -> None:
    """Stop the session even if this handler is cancelled mid-cleanup.

    A cancelled handler (server shutdown, test client teardown) must not abandon the cleanup:
    pending captions would be lost and live connections left open. The stop runs as its own
    task, shielded from the cancellation, which is re-raised only after it has been handed off.
    """
    task = asyncio.ensure_future(session.stop())
    _cleanup_tasks.add(task)
    task.add_done_callback(_cleanup_tasks.discard)
    await asyncio.shield(task)
