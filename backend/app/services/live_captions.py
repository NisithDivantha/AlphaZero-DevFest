"""Live captions: stream PCM audio to a live transcription model and emit caption events.

One :class:`ChannelStream` serves one audio channel (the local microphone or the remote
meeting mix). It owns the connection lifecycle:

* **Utterances.** The live model sends cumulative *interim* text for the current utterance and
  a *final* when it ends. We turn that into caption events with stable ids, so a UI replaces
  the previous interim instead of appending.
* **Timing.** Live events carry no timestamps, so captions are timed from our own audio
  clock: the number of samples accepted so far plus the channel's session offset. Times are
  approximate; the post-meeting transcript is the precise record.
* **Rotation.** Sessions are capped (about 10 minutes). Before the cap we open a new session
  *first*, switch audio to it, and retire the old one (``make-before-break``), preferably at a
  quiet moment so a sentence is not split. No audio is lost.
* **Reconnect.** If a connection dies, incoming audio queues (bounded, oldest dropped) and is
  replayed in order once a new session is up.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

logger = logging.getLogger(__name__)

SAMPLE_RATE = 16_000
BYTES_PER_SAMPLE = 2  # 16-bit mono PCM

Channel = Literal["local", "remote"]
ConnectionState = Literal["connecting", "live", "reconnecting"]


@dataclass(frozen=True, slots=True)
class LiveEvent:
    """A transcription event from a live connection."""

    kind: Literal["interim", "final", "go_away"]
    text: str = ""


class LiveConnection(Protocol):
    """One open live transcription session."""

    async def send_audio(self, pcm: bytes) -> None: ...

    async def end_audio(self) -> None:
        """Signal end of audio so the model finalizes the current utterance."""

    def events(self) -> AsyncIterator[LiveEvent]: ...

    async def close(self) -> None: ...


class LiveEngine(Protocol):
    """Opens live transcription sessions."""

    async def connect(self, vocabulary: Sequence[str]) -> LiveConnection: ...


@dataclass(frozen=True, slots=True)
class CaptionEvent:
    """A caption update for one utterance. ``final`` captions replace earlier interims."""

    channel: Channel
    utterance_id: str
    text: str
    final: bool
    start_sec: float
    end_sec: float


@dataclass(frozen=True, slots=True)
class LiveConfig:
    """Timing and capacity settings."""

    rotate_soft_sec: float = 480.0  # rotate at the next quiet moment after this age
    rotate_hard_sec: float = 570.0  # rotate regardless of speech after this age
    quiet_sec: float = 1.2  # no text change for this long counts as a quiet moment
    rotation_retry_sec: float = 5.0
    retire_timeout_sec: float = 8.0  # wait this long for an old session's last final
    stop_flush_timeout_sec: float = 2.0  # wait this long on stop before closing the live session
    first_interim_lag_sec: float = 1.5  # estimated delay between speech start and first text
    queue_frames: int = 600  # about 60 s of 100 ms frames buffered while reconnecting
    reconnect_delays_sec: tuple[float, ...] = (0.5, 1.0, 2.0, 4.0, 8.0)
    stop_timeout_sec: float = 10.0


CaptionCallback = Callable[[CaptionEvent], Awaitable[None]]
StatusCallback = Callable[[Channel, ConnectionState], Awaitable[None]]


@dataclass(slots=True)
class _Utterance:
    """Cumulative state of the utterance currently being recognised on one connection."""

    utterance_id: str | None = None
    text: str = ""
    start_sec: float = 0.0
    last_change_sec: float = 0.0


@dataclass(slots=True)
class _Handle:
    """An open connection with its receiver task and utterance state."""

    conn: LiveConnection
    utterance: _Utterance = field(default_factory=_Utterance)
    receiver: asyncio.Task[None] | None = None


class ChannelStream:
    """Streams one audio channel to a live engine and emits caption events."""

    def __init__(
        self,
        channel: Channel,
        engine: LiveEngine,
        vocabulary: Sequence[str],
        offset_sec: float,
        on_caption: CaptionCallback,
        on_status: StatusCallback,
        cfg: LiveConfig | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._channel: Channel = channel
        self._engine = engine
        self._vocabulary = list(vocabulary)
        self._offset_sec = offset_sec
        self._on_caption = on_caption
        self._on_status = on_status
        self._cfg = cfg or LiveConfig()
        self._clock = clock

        self._queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=self._cfg.queue_frames)
        self._samples = 0
        self._current: _Handle | None = None
        self._conn_since = 0.0
        self._conn_dead = False
        self._go_away = False
        self._next_rotation_try = 0.0
        self._last_change = clock()
        self._last_end_sec = 0.0
        self._utterance_count = 0
        self._stopped = False
        self._pump_task: asyncio.Task[None] | None = None
        self._background: set[asyncio.Task[None]] = set()
        self.dropped_frames = 0

    # ------------------------------------------------------------------ public API

    def start(self) -> None:
        """Begin connecting and pumping audio. Frames pushed before the connection are queued."""
        self._pump_task = asyncio.create_task(self._pump())

    def push_audio(self, pcm: bytes) -> None:
        """Accept a PCM frame. Never blocks; drops the oldest frame if the queue is full."""
        if self._stopped or not pcm:
            return
        self._samples += len(pcm) // BYTES_PER_SAMPLE
        if self._queue.full():
            self._queue.get_nowait()
            self.dropped_frames += 1
            if self.dropped_frames == 1:
                logger.warning("%s caption queue full; dropping oldest audio", self._channel)
        self._queue.put_nowait(pcm)

    async def stop(self) -> None:
        """Flush queued audio, finalize the current utterance, and close everything."""
        if self._stopped:
            return
        self._stopped = True
        logger.debug("%s stream stopping", self._channel)
        if self._queue.full():
            self._queue.get_nowait()
        self._queue.put_nowait(None)

        if self._pump_task is not None:
            done, _ = await asyncio.wait({self._pump_task}, timeout=self._cfg.stop_timeout_sec)
            if not done:
                self._pump_task.cancel()
        flush_timeout = min(self._cfg.retire_timeout_sec, self._cfg.stop_flush_timeout_sec)
        current = self._current
        if current is not None:
            with contextlib.suppress(Exception):
                await current.conn.end_audio()
            if current.receiver is not None:
                await asyncio.wait({current.receiver}, timeout=flush_timeout)
            await self._close_handle(current)
        if self._background:  # let retiring sessions deliver their last events
            await asyncio.wait(set(self._background), timeout=flush_timeout)
        for task in list(self._background):
            task.cancel()
        await asyncio.gather(*self._background, return_exceptions=True)
        if self._pump_task is not None:
            await asyncio.gather(self._pump_task, return_exceptions=True)
        logger.debug("%s stream stopped", self._channel)

    # ------------------------------------------------------------------ audio pump

    def _position_sec(self) -> float:
        return self._offset_sec + self._samples / SAMPLE_RATE

    async def _pump(self) -> None:
        pending: bytes | None = None
        await self._connect_loop("connecting")
        while True:
            pcm = pending if pending is not None else await self._queue.get()
            pending = None
            if pcm is None:
                return
            if self._conn_dead:
                await self._connect_loop("reconnecting")
            else:
                await self._maybe_rotate()
            assert self._current is not None
            try:
                await self._current.conn.send_audio(pcm)
            except Exception:
                logger.warning("%s send failed; reconnecting", self._channel, exc_info=True)
                self._conn_dead = True
                pending = pcm  # replay after reconnecting

    async def _connect_loop(self, state: ConnectionState) -> None:
        """(Re)connect with backoff until it succeeds or the stream is cancelled."""
        await self._on_status(self._channel, state)
        old, self._current = self._current, None
        if old is not None:
            self._spawn(self._retire(old, end_audio=False))
        attempt = 0
        while True:
            try:
                handle = await self._open()
                break
            except asyncio.CancelledError:
                raise
            except Exception:
                delays = self._cfg.reconnect_delays_sec
                delay = delays[min(attempt, len(delays) - 1)]
                logger.warning(
                    "%s connect failed (attempt %d); retrying in %.1fs",
                    self._channel, attempt + 1, delay, exc_info=True,
                )
                attempt += 1
                await asyncio.sleep(delay)
        self._install(handle)
        await self._on_status(self._channel, "live")

    async def _open(self) -> _Handle:
        conn = await self._engine.connect(self._vocabulary)
        handle = _Handle(conn=conn)
        handle.receiver = asyncio.create_task(self._receive(handle))
        return handle

    def _install(self, handle: _Handle) -> None:
        self._current = handle
        self._conn_since = self._clock()
        self._conn_dead = False
        self._go_away = False

    # ------------------------------------------------------------------ rotation

    async def _maybe_rotate(self) -> None:
        now = self._clock()
        if now < self._next_rotation_try:
            return
        age = now - self._conn_since
        quiet = now - self._last_change >= self._cfg.quiet_sec
        due = (
            self._go_away
            or age >= self._cfg.rotate_hard_sec
            or (age >= self._cfg.rotate_soft_sec and quiet)
        )
        if not due:
            return
        old = self._current
        try:
            new = await self._open()
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.warning("%s rotation failed; keeping current session", self._channel,
                           exc_info=True)
            self._next_rotation_try = now + self._cfg.rotation_retry_sec
            return
        self._install(new)  # audio now flows to the new session: no gap
        if old is not None:
            logger.info("%s live session rotated after %.0fs", self._channel, age)
            self._spawn(self._retire(old, end_audio=True))

    async def _retire(self, handle: _Handle, *, end_audio: bool) -> None:
        """Let an old session deliver its last events, then close it."""
        try:
            if end_audio:
                with contextlib.suppress(Exception):
                    await handle.conn.end_audio()
            if handle.receiver is not None:
                await asyncio.wait({handle.receiver}, timeout=self._cfg.retire_timeout_sec)
        finally:
            await self._close_handle(handle)  # always release the connection, even if cancelled

    @staticmethod
    async def _close_handle(handle: _Handle) -> None:
        with contextlib.suppress(Exception):
            await handle.conn.close()
        if handle.receiver is not None:
            await asyncio.gather(handle.receiver, return_exceptions=True)

    # ------------------------------------------------------------------ events

    async def _receive(self, handle: _Handle) -> None:
        try:
            async for event in handle.conn.events():
                await self._handle(event, handle)
        except asyncio.CancelledError:
            raise
        except Exception:
            if self._stopped:
                logger.debug("%s live receiver closed during stop", self._channel)
            else:
                logger.warning("%s live receiver failed", self._channel, exc_info=True)
            if handle is self._current:
                self._conn_dead = True
        else:
            if handle is self._current and not self._stopped:
                self._conn_dead = True  # the server closed the session
        finally:
            await self._flush(handle.utterance)

    async def _handle(self, event: LiveEvent, handle: _Handle) -> None:
        if event.kind == "go_away":
            if handle is self._current:
                self._go_away = True
            return

        utterance = handle.utterance
        text = event.text.strip()
        pos = self._position_sec()
        if event.kind == "interim":
            if not text or text == utterance.text:
                return
            self._begin(utterance, pos)
            utterance.text = text
            utterance.last_change_sec = pos
            self._last_change = self._clock()
            await self._emit(utterance, final=False)
            return

        # final
        text = text or utterance.text
        if not text:
            self._reset(utterance)
            return
        self._begin(utterance, pos)
        if not utterance.text:
            utterance.last_change_sec = pos  # final without interims: end is "now"
        utterance.text = text
        await self._emit(utterance, final=True)
        self._reset(utterance)

    def _begin(self, utterance: _Utterance, pos: float) -> None:
        if utterance.utterance_id is not None:
            return
        self._utterance_count += 1
        utterance.utterance_id = f"{self._channel}-{self._utterance_count}"
        utterance.start_sec = max(self._last_end_sec, pos - self._cfg.first_interim_lag_sec)
        utterance.last_change_sec = pos

    @staticmethod
    def _reset(utterance: _Utterance) -> None:
        utterance.utterance_id = None
        utterance.text = ""

    async def _flush(self, utterance: _Utterance) -> None:
        """Emit text still pending when a connection ends, so nothing recognised is lost."""
        if utterance.utterance_id is not None and utterance.text:
            await self._emit(utterance, final=True)
        self._reset(utterance)

    async def _emit(self, utterance: _Utterance, *, final: bool) -> None:
        assert utterance.utterance_id is not None
        start = utterance.start_sec
        end = max(utterance.last_change_sec, start + 0.1)
        if final:
            self._last_end_sec = max(self._last_end_sec, end)
        try:
            await self._on_caption(
                CaptionEvent(
                    channel=self._channel,
                    utterance_id=utterance.utterance_id,
                    text=utterance.text,
                    final=final,
                    start_sec=round(start, 2),
                    end_sec=round(end, 2),
                )
            )
        except Exception:
            logger.warning("%s caption callback failed", self._channel, exc_info=True)

    def _spawn(self, coro: Awaitable[None]) -> None:
        task = asyncio.ensure_future(coro)
        self._background.add(task)
        task.add_done_callback(self._background.discard)
