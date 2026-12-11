"""Tests for the Gemini live adapter: event translation, looping, config."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from types import SimpleNamespace

import pytest
from google.genai import errors, types

from app.services.gemini_live import (
    AUDIO_MIME_TYPE,
    MAX_VOCABULARY_TERMS,
    GeminiLiveConnection,
    GeminiLiveEngine,
    translate_message,
)
from app.services.live_captions import LiveEvent


def message(interim: str | None = None, final: str | None = None, go_away: bool = False):
    content = types.LiveServerContent(
        interim_input_transcription=types.Transcription(text=interim) if interim else None,
        input_transcription=types.Transcription(text=final) if final is not None else None,
    )
    return types.LiveServerMessage(
        server_content=content, go_away=types.LiveServerGoAway(time_left="30s") if go_away else None
    )


def test_translate_interim_final_and_go_away() -> None:
    interim = translate_message(message(interim="Good morning"))
    final = translate_message(message(final="Good morning."))
    assert interim == [LiveEvent("interim", "Good morning")]
    assert final == [LiveEvent("final", "Good morning.")]
    assert translate_message(message(go_away=True)) == [LiveEvent("go_away")]


def test_translate_ignores_empty_messages_and_keeps_order() -> None:
    assert translate_message(types.LiveServerMessage()) == []
    both = translate_message(message(interim="a b", final="a b."))
    assert [e.kind for e in both] == ["interim", "final"]  # interim first, then the final


class FakeSession:
    """Yields scripted turns; the next receive() after the script is exhausted raises."""

    def __init__(self, turns: list[list[types.LiveServerMessage]]) -> None:
        self._turns = list(turns)
        self.sent: list[dict] = []

    async def send_realtime_input(self, **kwargs) -> None:
        self.sent.append(kwargs)

    async def receive(self) -> AsyncIterator[types.LiveServerMessage]:
        if not self._turns:
            raise errors.APIError(1000, {"error": {"message": "closed"}})
        for item in self._turns.pop(0):
            yield item


class FakeManager:
    def __init__(self) -> None:
        self.exited = 0

    async def __aexit__(self, *_exc) -> None:
        self.exited += 1


def test_events_reenter_receive_across_turns_then_surface_the_close_error() -> None:
    async def scenario() -> None:
        session = FakeSession([[message(interim="one")], [message(final="one.")]])
        conn = GeminiLiveConnection(FakeManager(), session)
        seen: list[LiveEvent] = []
        with pytest.raises(errors.APIError):
            async for event in conn.events():
                seen.append(event)
        assert seen == [LiveEvent("interim", "one"), LiveEvent("final", "one.")]

    asyncio.run(scenario())


def test_send_end_and_close_are_idempotent() -> None:
    async def scenario() -> None:
        session, manager = FakeSession([]), FakeManager()
        conn = GeminiLiveConnection(manager, session)
        await conn.send_audio(b"\x00\x01")
        await conn.end_audio()
        await conn.close()
        await conn.close()
        assert session.sent[0]["audio"].mime_type == AUDIO_MIME_TYPE
        assert session.sent[0]["audio"].data == b"\x00\x01"
        assert session.sent[1] == {"audio_stream_end": True}
        assert manager.exited == 1

    asyncio.run(scenario())


def test_events_stop_after_close_without_touching_the_session() -> None:
    async def scenario() -> None:
        conn = GeminiLiveConnection(FakeManager(), FakeSession([]))
        await conn.close()
        assert [e async for e in conn.events()] == []

    asyncio.run(scenario())


def test_config_mirrors_the_probe_and_caps_vocabulary() -> None:
    engine = GeminiLiveEngine(lambda: SimpleNamespace(), model="m")
    cfg = engine.build_config(["Kandy", " Kandy ", "", "Nimal"])
    transcription = cfg.input_audio_transcription
    assert cfg.response_modalities == ["TEXT"]
    assert transcription.language_codes == []  # auto-detect, as verified by the probe
    assert transcription.custom_vocabulary == ["Kandy", "Nimal"]

    many = engine.build_config([f"term{i}" for i in range(MAX_VOCABULARY_TERMS + 25)])
    assert len(many.input_audio_transcription.custom_vocabulary) == MAX_VOCABULARY_TERMS
    assert engine.build_config([]).input_audio_transcription.custom_vocabulary is None


def test_language_hints_are_passed_through() -> None:
    engine = GeminiLiveEngine(lambda: SimpleNamespace(), language_codes=["si-LK", "en-US"])
    assert engine.build_config([]).input_audio_transcription.language_codes == ["si-LK", "en-US"]


def test_close_suppresses_api_error_from_closing_socket() -> None:
    closed_signal = asyncio.Event()

    class BlockingSession:
        async def send_realtime_input(self, **_kwargs) -> None:
            return None

        async def receive(self) -> AsyncIterator[types.LiveServerMessage]:
            await closed_signal.wait()
            raise errors.APIError(1000, {"error": {"message": "1000 None."}})
            yield  # pragma: no cover

    class ClosingManager:
        async def __aexit__(self, *_exc) -> None:
            closed_signal.set()

    async def scenario() -> None:
        conn = GeminiLiveConnection(ClosingManager(), BlockingSession())
        collected: list[LiveEvent] = []

        async def consume() -> None:
            async for event in conn.events():
                collected.append(event)

        task = asyncio.create_task(consume())
        await asyncio.sleep(0)
        await conn.close()
        await asyncio.wait_for(task, timeout=1.0)
        assert collected == []

    asyncio.run(scenario())


def test_end_audio_stops_reentering_receive_after_turn_completes() -> None:
    async def scenario() -> None:
        session = FakeSession([[message(final="done.")], [message(final="never reached")]])
        conn = GeminiLiveConnection(FakeManager(), session)
        await conn.end_audio()
        await conn.end_audio()  # idempotent
        seen = [event async for event in conn.events()]
        assert seen == [LiveEvent("final", "done.")]
        assert len(session.sent) == 1

    asyncio.run(scenario())
