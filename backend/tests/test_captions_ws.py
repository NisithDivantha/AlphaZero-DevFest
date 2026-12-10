"""End-to-end tests of the captions WebSocket with a scripted fake Gemini engine."""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncIterator, Iterator, Sequence
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.main import app, get_live_config, get_live_engine, get_session_store
from app.models.schemas import SpeakerInterval
from app.services.database import Database
from app.services.live_captions import LiveConfig, LiveConnection, LiveEvent
from app.services.session_store import SessionStore

PCM = b"\x00\x00" * 1600  # 100 ms


def frame(channel: int) -> bytes:
    return bytes([channel]) + PCM


class ScriptedConnection:
    """Emits scripted events when the Nth audio frame arrives."""

    def __init__(self, script: dict[int, list[LiveEvent]]) -> None:
        self._script = script
        self._received = 0
        self._events: asyncio.Queue[LiveEvent | None] = asyncio.Queue()

    async def send_audio(self, pcm: bytes) -> None:
        self._received += 1
        for event in self._script.get(self._received, []):
            self._events.put_nowait(event)

    async def end_audio(self) -> None:
        return None

    async def events(self) -> AsyncIterator[LiveEvent]:
        while (event := await self._events.get()) is not None:
            yield event

    async def close(self) -> None:
        self._events.put_nowait(None)


class ScriptedEngine:
    def __init__(self) -> None:
        self.script: dict[int, list[LiveEvent]] = {}
        self.vocabularies: list[list[str]] = []

    async def connect(self, vocabulary: Sequence[str]) -> LiveConnection:
        self.vocabularies.append(list(vocabulary))
        return ScriptedConnection(self.script)  # type: ignore[return-value]


class Env:
    def __init__(self, client: TestClient, store: SessionStore, engine: ScriptedEngine) -> None:
        self.client, self.store, self.engine = client, store, engine

    def new_session(self, **kwargs: Any) -> str:
        defaults = {"title": "Sync", "local_speaker_name": "Dilan"}
        return self.store.create_session(**{**defaults, **kwargs}).session_id

    def url(self, session_id: str) -> str:
        return f"/ws/sessions/{session_id}/captions"


@pytest.fixture()
def env(tmp_path: Path) -> Iterator[Env]:
    store = SessionStore(Database(tmp_path / "t.db"))
    engine = ScriptedEngine()
    app.dependency_overrides[get_session_store] = lambda: store
    app.dependency_overrides[get_live_engine] = lambda: engine
    app.dependency_overrides[get_live_config] = lambda: LiveConfig(
        retire_timeout_sec=0.2, stop_timeout_sec=2.0, reconnect_delays_sec=(0.0,)
    )
    with TestClient(app) as client:
        yield Env(client, store, engine)
    app.dependency_overrides.clear()


def start(ws: Any, local_offset: float = 0.0, remote_offset: float = 0.0) -> None:
    ws.send_json(
        {"type": "start", "local_offset_sec": local_offset, "remote_offset_sec": remote_offset}
    )


def read_until(ws: Any, predicate: Any, limit: int = 40) -> list[dict[str, Any]]:
    """Read messages until one satisfies ``predicate``; return everything read."""
    seen: list[dict[str, Any]] = []
    for _ in range(limit):
        seen.append(ws.receive_json())
        if predicate(seen[-1]):
            return seen
    raise AssertionError(f"No matching message in {seen}")


def read_until_closed(ws: Any, limit: int = 40) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []
    for _ in range(limit):
        try:
            seen.append(ws.receive_json())
        except WebSocketDisconnect:
            return seen
    raise AssertionError("Socket did not close")


def is_final(message: dict[str, Any]) -> bool:
    return message["type"] == "caption" and message["final"]


def test_unknown_session_is_rejected(env: Env) -> None:
    with pytest.raises(WebSocketDisconnect), env.client.websocket_connect(env.url("nope")):
        pass


def test_local_channel_captions_are_attributed_to_the_local_user_and_persisted(env: Env) -> None:
    session_id = env.new_session(keywords=["Kandy"])
    env.engine.script = {1: [LiveEvent("interim", "hello"), LiveEvent("final", "hello there.")]}

    with env.client.websocket_connect(env.url(session_id)) as ws:
        start(ws)
        assert read_until(ws, lambda m: m["type"] == "ready")
        ws.send_bytes(frame(0))
        messages = read_until(ws, is_final)
        ws.send_json({"type": "stop"})
        read_until_closed(ws)

    interim = next(m for m in messages if m["type"] == "caption" and not m["final"])
    final = messages[-1]
    assert interim["utterance_id"] == final["utterance_id"]  # same utterance: UI replaces it
    assert (final["channel"], final["text"]) == ("local", "hello there.")
    assert final["speakers"] == ["Dilan"]
    assert {"Kandy", "Dilan"} <= set(env.engine.vocabularies[0])

    [segment] = env.store.get_transcript(session_id)
    assert (segment.track, segment.speaker) == ("local", "Dilan")
    assert segment.speaker_source == "local-track"
    assert segment.text == "hello there."


def test_remote_captions_get_names_from_the_dom_timeline_and_flag_overlap(env: Env) -> None:
    session_id = env.new_session()
    env.store.add_speaker_intervals(
        session_id,
        [
            SpeakerInterval(start_sec=0, end_sec=60, speakers=["Amal"], is_overlap=False),
            SpeakerInterval(start_sec=60, end_sec=120, speakers=["Amal", "Bimal"], is_overlap=True),
            SpeakerInterval(start_sec=0, end_sec=120, speakers=["Dilan"], is_overlap=False),
        ],
    )
    env.engine.script = {1: [LiveEvent("final", "solo speaker")]}

    with env.client.websocket_connect(env.url(session_id)) as ws:
        start(ws)
        read_until(ws, lambda m: m["type"] == "ready")
        ws.send_bytes(frame(1))
        solo = read_until(ws, is_final)[-1]
        ws.send_json({"type": "stop"})
        read_until_closed(ws)

    # The local user (Dilan) lit during the same time is excluded from remote attribution.
    assert solo["channel"] == "remote" and solo["speakers"] == ["Amal"] and not solo["is_overlap"]
    [segment] = env.store.get_transcript(session_id)
    assert (segment.speaker, segment.speaker_source) == ("Amal", "dom-only")


def test_remote_overlap_is_reported_with_all_names(env: Env) -> None:
    session_id = env.new_session()
    env.store.add_speaker_intervals(
        session_id,
        [SpeakerInterval(start_sec=0, end_sec=60, speakers=["Amal", "Bimal"], is_overlap=True)],
    )
    env.engine.script = {1: [LiveEvent("final", "talking over each other")]}

    with env.client.websocket_connect(env.url(session_id)) as ws:
        start(ws)
        read_until(ws, lambda m: m["type"] == "ready")
        ws.send_bytes(frame(1))
        final = read_until(ws, is_final)[-1]
        ws.send_json({"type": "stop"})
        read_until_closed(ws)

    assert final["speakers"] == ["Amal", "Bimal"] and final["is_overlap"] is True
    [segment] = env.store.get_transcript(session_id)
    assert segment.speaker == "Amal + Bimal" and segment.overlap_speakers == ["Amal", "Bimal"]


def test_remote_caption_without_dom_data_falls_back_to_unknown(env: Env) -> None:
    session_id = env.new_session()
    env.engine.script = {1: [LiveEvent("final", "who said this")]}
    with env.client.websocket_connect(env.url(session_id)) as ws:
        start(ws)
        read_until(ws, lambda m: m["type"] == "ready")
        ws.send_bytes(frame(1))
        final = read_until(ws, is_final)[-1]
        ws.send_json({"type": "stop"})
        read_until_closed(ws)
    assert final["speakers"] == []
    assert env.store.get_transcript(session_id)[0].speaker == "Unknown"


def test_protocol_errors_are_reported_once_without_dropping_the_connection(env: Env) -> None:
    session_id = env.new_session()
    with env.client.websocket_connect(env.url(session_id)) as ws:
        ws.send_bytes(frame(0))  # audio before start
        ws.send_bytes(frame(0))  # same error again: reported only once
        ws.send_bytes(b"\x00\x01\x02\x03")  # 3 PCM bytes: not whole 16-bit samples
        ws.send_bytes(bytes([7]) + PCM)  # unknown channel
        ws.send_text("not json")
        start(ws)
        start(ws)  # second start
        messages = read_until(ws, lambda m: m.get("code") == "already_started")
        ws.send_json({"type": "stop"})
        read_until_closed(ws)

    codes = [m["code"] for m in messages if m["type"] == "error"]
    assert sorted(codes) == sorted(
        ["not_started", "bad_frame", "bad_channel", "bad_message", "already_started"]
    )


def test_stop_flushes_a_pending_interim_as_a_final_caption(env: Env) -> None:
    session_id = env.new_session()
    env.engine.script = {1: [LiveEvent("interim", "unfinished thought")]}

    with env.client.websocket_connect(env.url(session_id)) as ws:
        start(ws)
        read_until(ws, lambda m: m["type"] == "ready")
        ws.send_bytes(frame(0))
        read_until(ws, lambda m: m["type"] == "caption" and not m["final"])
        ws.send_json({"type": "stop"})
        after_stop = read_until_closed(ws)

    finals = [m for m in after_stop if is_final(m)]
    assert [m["text"] for m in finals] == ["unfinished thought"]
    assert [s.text for s in env.store.get_transcript(session_id)] == ["unfinished thought"]


def test_reconnecting_clients_never_collide_on_segment_ids(env: Env) -> None:
    session_id = env.new_session()
    env.engine.script = {1: [LiveEvent("final", "first connection")]}
    for text in ("first connection", "second connection"):
        env.engine.script = {1: [LiveEvent("final", text)]}
        with env.client.websocket_connect(env.url(session_id)) as ws:
            start(ws)
            read_until(ws, lambda m: m["type"] == "ready")
            ws.send_bytes(frame(0))
            read_until(ws, is_final)
            ws.send_json({"type": "stop"})
            read_until_closed(ws)

    texts = sorted(s.text for s in env.store.get_transcript(session_id))
    assert texts == ["first connection", "second connection"]


def test_client_disconnect_mid_stream_shuts_down_cleanly(env: Env) -> None:
    session_id = env.new_session()
    env.engine.script = {1: [LiveEvent("interim", "half a sentence")]}
    with env.client.websocket_connect(env.url(session_id)) as ws:
        start(ws)
        read_until(ws, lambda m: m["type"] == "ready")
        ws.send_bytes(frame(0))
        read_until(ws, lambda m: m["type"] == "caption")
    # Shutdown continues on the server after the client is gone: the pending interim is
    # flushed to the store a moment later.
    deadline = time.monotonic() + 5.0
    while not env.store.get_transcript(session_id) and time.monotonic() < deadline:
        time.sleep(0.05)
    assert [s.text for s in env.store.get_transcript(session_id)] == ["half a sentence"]


def test_cleanup_survives_cancellation_of_the_handler() -> None:
    from app.captions_ws import _stop_shielded

    completed = asyncio.Event()

    class SlowSession:
        async def stop(self) -> None:
            await asyncio.sleep(0.05)  # cleanup still in progress when the handler is cancelled
            completed.set()

    async def scenario() -> None:
        handler = asyncio.create_task(_stop_shielded(SlowSession()))  # type: ignore[arg-type]
        await asyncio.sleep(0)
        handler.cancel()
        with pytest.raises(asyncio.CancelledError):
            await handler
        await asyncio.wait_for(completed.wait(), timeout=2.0)  # cleanup was not abandoned

    asyncio.run(scenario())


def test_stop_ignores_client_disconnected_when_closing_websocket(tmp_path: Path) -> None:
    import json

    from uvicorn.protocols.utils import ClientDisconnected

    from app.captions_ws import serve_captions

    class DisconnectingWebSocket:
        def __init__(self) -> None:
            self.sent: list[dict[str, Any]] = []
            self._incoming = [
                {"type": "websocket.receive", "text": json.dumps({"type": "start"})},
                {"type": "websocket.receive", "text": json.dumps({"type": "stop"})},
            ]

        async def accept(self) -> None:
            return None

        async def receive(self) -> dict[str, Any]:
            return self._incoming.pop(0)

        async def send_json(self, data: dict[str, Any]) -> None:
            self.sent.append(data)

        async def close(self) -> None:
            raise ClientDisconnected()

    store = SessionStore(Database(tmp_path / "t.db"))
    meeting = store.create_session(title="Sync", local_speaker_name="Dilan")
    cfg = LiveConfig(retire_timeout_sec=0.05, stop_flush_timeout_sec=0.05, stop_timeout_sec=1.0)
    ws = DisconnectingWebSocket()

    asyncio.run(serve_captions(ws, meeting, ScriptedEngine(), store, cfg))  # type: ignore[arg-type]
    assert {"type": "ready"} in ws.sent
