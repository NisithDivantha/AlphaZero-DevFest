"""Tests for ChannelStream: utterances, timing, rotation, reconnect and shutdown."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any

from app.services.live_captions import (
    CaptionEvent,
    ChannelStream,
    LiveConfig,
    LiveConnection,
    LiveEvent,
)

FRAME = b"\x00\x00" * 1600  # 100 ms of 16 kHz mono PCM


class FakeConnection:
    def __init__(self) -> None:
        self.frames: list[bytes] = []
        self.ended = False
        self.closed = False
        self.fail_sends = 0
        self._events: asyncio.Queue[LiveEvent | None] = asyncio.Queue()

    def emit(self, kind: str, text: str = "") -> None:
        self._events.put_nowait(LiveEvent(kind, text))  # type: ignore[arg-type]

    def server_close(self) -> None:
        self._events.put_nowait(None)

    async def send_audio(self, pcm: bytes) -> None:
        if self.fail_sends > 0:
            self.fail_sends -= 1
            raise ConnectionError("socket closed")
        self.frames.append(pcm)

    async def end_audio(self) -> None:
        self.ended = True

    async def events(self) -> AsyncIterator[LiveEvent]:
        while (event := await self._events.get()) is not None:
            yield event

    async def close(self) -> None:
        self.closed = True
        self._events.put_nowait(None)


class FakeEngine:
    def __init__(self) -> None:
        self.connections: list[FakeConnection] = []
        self.connect_failures = 0
        self.gate: asyncio.Event | None = None
        self.vocabularies: list[list[str]] = []

    async def connect(self, vocabulary: Sequence[str]) -> LiveConnection:
        if self.gate is not None:
            await self.gate.wait()
        if self.connect_failures > 0:
            self.connect_failures -= 1
            raise ConnectionError("cannot connect")
        self.vocabularies.append(list(vocabulary))
        conn = FakeConnection()
        self.connections.append(conn)
        return conn  # type: ignore[return-value]


@dataclass
class Harness:
    engine: FakeEngine = field(default_factory=FakeEngine)
    captions: list[CaptionEvent] = field(default_factory=list)
    statuses: list[str] = field(default_factory=list)
    now: float = 0.0
    stream: ChannelStream | None = None

    async def on_caption(self, event: CaptionEvent) -> None:
        self.captions.append(event)

    async def on_status(self, _channel: str, state: str) -> None:
        self.statuses.append(state)

    def make(self, *, offset_sec: float = 0.0, **cfg: Any) -> ChannelStream:
        defaults = {"reconnect_delays_sec": (0.0,), "retire_timeout_sec": 0.2}
        self.stream = ChannelStream(
            "remote", self.engine, ["Kandy"], offset_sec, self.on_caption, self.on_status,
            LiveConfig(**{**defaults, **cfg}), clock=lambda: self.now,
        )
        self.stream.start()
        return self.stream

    @property
    def conn(self) -> FakeConnection:
        return self.engine.connections[-1]


async def settle(rounds: int = 30) -> None:
    for _ in range(rounds):
        await asyncio.sleep(0)


def run(scenario: Callable[[], Awaitable[None]]) -> None:
    asyncio.run(asyncio.wait_for(scenario(), timeout=10))


def test_interims_replace_each_other_and_final_closes_the_utterance() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make()
        stream.push_audio(FRAME)
        await settle()
        h.conn.emit("interim", "Good")
        h.conn.emit("interim", "Good morning")
        h.conn.emit("interim", "Good morning")  # unchanged: ignored
        h.conn.emit("interim", "  ")  # blank: ignored
        h.conn.emit("final", "Good morning.")
        h.conn.emit("interim", "Next")
        await settle()
        await stream.stop()

        texts = [(c.utterance_id, c.text, c.final) for c in h.captions]
        assert texts == [
            ("remote-1", "Good", False),
            ("remote-1", "Good morning", False),
            ("remote-1", "Good morning.", True),
            ("remote-2", "Next", False),
            ("remote-2", "Next", True),  # flushed as final when the stream stops
        ]
        assert h.engine.vocabularies == [["Kandy"]]

    run(scenario)


def test_captions_are_timed_from_the_audio_clock_with_the_channel_offset() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make(offset_sec=10.0, first_interim_lag_sec=1.5)
        for _ in range(20):  # 2.0 s of audio -> position 12.0
            stream.push_audio(FRAME)
        await settle()
        h.conn.emit("interim", "hello")
        await settle()
        for _ in range(10):  # +1.0 s -> position 13.0
            stream.push_audio(FRAME)
        await settle()
        h.conn.emit("interim", "hello there")
        await settle()  # handled at position 13.0, before more audio arrives
        for _ in range(20):  # +2.0 s -> position 15.0
            stream.push_audio(FRAME)
        await settle()
        h.conn.emit("final", "hello there.")
        await settle()
        await stream.stop()

        first, second, final = h.captions[0], h.captions[1], h.captions[2]
        assert first.start_sec == 10.5 and first.end_sec == 12.0
        assert second.start_sec == 10.5 and second.end_sec == 13.0
        assert final.final and final.start_sec == 10.5 and final.end_sec == 13.0

    run(scenario)


def test_final_without_interim_and_empty_final_with_pending_text() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make()
        stream.push_audio(FRAME)
        await settle()
        h.conn.emit("final", "Straight to final.")
        h.conn.emit("interim", "pending text")
        h.conn.emit("final", "")  # empty final reuses the pending interim text
        await settle()
        await stream.stop()
        finals = [c.text for c in h.captions if c.final]
        assert finals == ["Straight to final.", "pending text"]

    run(scenario)


def test_rotation_at_a_quiet_moment_loses_no_audio_and_keeps_old_finals() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make(rotate_soft_sec=10.0, rotate_hard_sec=100.0, quiet_sec=1.0)
        stream.push_audio(FRAME)
        await settle()
        old = h.conn
        h.conn.emit("interim", "speaking")
        await settle()

        h.now = 11.0  # past the soft limit and quiet since the last change
        stream.push_audio(FRAME)
        stream.push_audio(FRAME)
        await settle()

        assert len(h.engine.connections) == 2
        new = h.conn
        assert old.ended  # old session told to finalize
        assert len(old.frames) == 1 and len(new.frames) == 2  # nothing lost, no duplicates
        old.emit("final", "speaking.")  # the old session still delivers its last final
        old.server_close()
        await settle()
        assert [c.text for c in h.captions if c.final] == ["speaking."]
        assert old.closed
        await stream.stop()

    run(scenario)


def test_rotation_waits_for_a_pause_until_the_hard_limit() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make(rotate_soft_sec=10.0, rotate_hard_sec=20.0, quiet_sec=5.0)
        stream.push_audio(FRAME)
        await settle()
        h.conn.emit("interim", "talking")
        await settle()

        h.now = 12.0  # past the soft limit...
        h.conn.emit("interim", "still talking")  # ...but text just changed: not a quiet moment
        await settle()
        stream.push_audio(FRAME)
        await settle()
        assert len(h.engine.connections) == 1  # rotation deferred

        h.now = 21.0  # hard limit reached: rotate regardless of speech
        h.conn.emit("interim", "still talking, still going")
        await settle()
        stream.push_audio(FRAME)
        await settle()
        assert len(h.engine.connections) == 2
        await stream.stop()

    run(scenario)


def test_go_away_rotates_immediately() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make(rotate_soft_sec=1000.0, rotate_hard_sec=2000.0)
        stream.push_audio(FRAME)
        await settle()
        h.conn.emit("go_away")
        await settle()
        stream.push_audio(FRAME)
        await settle()
        assert len(h.engine.connections) == 2
        await stream.stop()

    run(scenario)


def test_failed_rotation_keeps_the_old_session_and_retries_later() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make(rotate_soft_sec=10.0, rotate_hard_sec=20.0, rotation_retry_sec=5.0)
        stream.push_audio(FRAME)
        await settle()
        first = h.conn

        h.now = 25.0
        h.engine.connect_failures = 1
        stream.push_audio(FRAME)
        await settle()
        assert len(h.engine.connections) == 1 and len(first.frames) == 2  # still on old session

        stream.push_audio(FRAME)  # within the retry delay: no new attempt
        await settle()
        assert len(h.engine.connections) == 1

        h.now = 31.0
        stream.push_audio(FRAME)
        await settle()
        assert len(h.engine.connections) == 2
        await stream.stop()

    run(scenario)


def test_send_failure_reconnects_and_replays_the_frame() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make()
        stream.push_audio(FRAME)
        await settle()
        h.conn.fail_sends = 1
        marker = b"\x01\x00" * 1600
        stream.push_audio(marker)
        stream.push_audio(FRAME)
        await settle()

        assert len(h.engine.connections) == 2
        assert h.engine.connections[1].frames == [marker, FRAME]  # replayed in order
        assert h.statuses == ["connecting", "live", "reconnecting", "live"]
        await stream.stop()

    run(scenario)


def test_server_closing_the_session_triggers_a_reconnect_on_next_audio() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make()
        stream.push_audio(FRAME)
        await settle()
        h.conn.emit("interim", "cut off mid-sentence")
        await settle()
        h.conn.server_close()
        await settle()
        stream.push_audio(FRAME)
        await settle()

        assert len(h.engine.connections) == 2 and len(h.engine.connections[1].frames) == 1
        # Text pending on the dead session is flushed as a final, not lost.
        assert [c.text for c in h.captions if c.final] == ["cut off mid-sentence"]
        await stream.stop()

    run(scenario)


def test_initial_connect_is_retried_and_queued_audio_is_delivered_in_order() -> None:
    async def scenario() -> None:
        h = Harness()
        h.engine.connect_failures = 2
        stream = h.make()
        frames = [bytes([i, 0]) * 1600 for i in range(1, 4)]
        for f in frames:
            stream.push_audio(f)
        await settle(60)
        assert h.conn.frames == frames
        assert h.statuses == ["connecting", "live"]
        await stream.stop()

    run(scenario)


def test_queue_overflow_drops_the_oldest_audio_while_disconnected() -> None:
    async def scenario() -> None:
        h = Harness()
        h.engine.gate = asyncio.Event()  # connection cannot be established yet
        stream = h.make(queue_frames=3)
        frames = [bytes([i, 0]) * 1600 for i in range(1, 6)]
        for f in frames:
            stream.push_audio(f)
        assert stream.dropped_frames == 2

        h.engine.gate.set()
        await settle(60)
        assert h.conn.frames == frames[2:]  # newest three survive, in order
        await stream.stop()

    run(scenario)


def test_stop_flushes_audio_signals_end_closes_and_ignores_later_audio() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make()
        for _ in range(3):
            stream.push_audio(FRAME)
        await settle()
        h.conn.emit("interim", "last words")
        await settle()
        await stream.stop()

        assert len(h.conn.frames) == 3 and h.conn.ended and h.conn.closed
        assert [c.text for c in h.captions if c.final] == ["last words"]
        stream.push_audio(FRAME)  # ignored after stop
        await settle()
        assert len(h.conn.frames) == 3

    run(scenario)


def test_stop_uses_stop_flush_timeout_instead_of_retire_timeout() -> None:
    async def scenario() -> None:
        h = Harness()
        stream = h.make(retire_timeout_sec=10.0, stop_flush_timeout_sec=0.05)
        stream.push_audio(FRAME)
        await settle()
        await asyncio.wait_for(stream.stop(), timeout=0.5)
        assert h.conn.ended and h.conn.closed

    run(scenario)
