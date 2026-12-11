"""Gemini Live adapter for :mod:`app.services.live_captions`.

Observed behaviour of ``gemini-3.5-transcribe-live`` (scripts/probe_live.py, API ``v1beta``):
``server_content.interim_input_transcription`` carries the *cumulative* text of the current
utterance, ``server_content.input_transcription`` carries its final text, and neither has
timestamps. ``go_away`` announces that the session is about to end.
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Callable, Sequence
from typing import Any

from google import genai
from google.genai import errors, types

from app.services.live_captions import LiveConnection, LiveEvent

logger = logging.getLogger(__name__)

AUDIO_MIME_TYPE = "audio/pcm;rate=16000"
MAX_VOCABULARY_TERMS = 100  # the live API recommends staying within this


def translate_message(message: types.LiveServerMessage) -> list[LiveEvent]:
    """Convert one server message into zero or more :class:`LiveEvent` objects, in order."""
    events: list[LiveEvent] = []
    if message.go_away is not None:
        events.append(LiveEvent("go_away"))
    content = message.server_content
    if content is None:
        return events
    if content.interim_input_transcription and content.interim_input_transcription.text:
        events.append(LiveEvent("interim", content.interim_input_transcription.text))
    if content.input_transcription and content.input_transcription.text is not None:
        events.append(LiveEvent("final", content.input_transcription.text))
    return events


class GeminiLiveConnection:
    """An open Gemini live session wrapped as a :class:`LiveConnection`."""

    def __init__(self, manager: Any, session: Any) -> None:
        self._manager = manager
        self._session = session
        self._ended = False
        self._closed = False

    async def send_audio(self, pcm: bytes) -> None:
        await self._session.send_realtime_input(
            audio=types.Blob(data=pcm, mime_type=AUDIO_MIME_TYPE)
        )

    async def end_audio(self) -> None:
        if self._closed or self._ended:
            return
        self._ended = True
        await self._session.send_realtime_input(audio_stream_end=True)

    async def events(self) -> AsyncIterator[LiveEvent]:
        """Yield events until the connection fails or is closed.

        The SDK's ``receive()`` stops at each turn boundary, so it is re-entered unless
        ``end_audio()`` has already signalled the final turn. Closing the socket causes a
        blocked ``receive()`` to raise ``APIError`` (code 1000); when ``close()`` triggered
        it, exit cleanly instead of surfacing an error.
        """
        while not self._closed:
            try:
                async for message in self._session.receive():
                    for event in translate_message(message):
                        yield event
            except errors.APIError:
                if self._closed:
                    return
                raise
            if self._ended:
                return

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        await self._manager.__aexit__(None, None, None)


class GeminiLiveEngine:
    """Opens live transcription sessions against the Gemini API."""

    def __init__(
        self,
        client_factory: Callable[[], genai.Client],
        *,
        model: str = "gemini-3.5-transcribe-live",
        language_codes: Sequence[str] = (),
        smart_transcription: bool = False,
    ) -> None:
        self._client_factory = client_factory
        self._model = model
        self._language_codes = list(language_codes)
        self._smart_transcription = smart_transcription

    def build_config(self, vocabulary: Sequence[str]) -> types.LiveConnectConfig:
        terms = list(dict.fromkeys(t.strip() for t in vocabulary if t.strip()))
        if len(terms) > MAX_VOCABULARY_TERMS:
            logger.warning("Trimming custom vocabulary from %d to %d terms",
                           len(terms), MAX_VOCABULARY_TERMS)
        return types.LiveConnectConfig(
            response_modalities=["TEXT"],
            input_audio_transcription=types.AudioTranscriptionConfig(
                language_codes=self._language_codes,
                custom_vocabulary=terms[:MAX_VOCABULARY_TERMS] or None,
                mode=(
                    types.AudioTranscriptionConfigMode.SMART
                    if self._smart_transcription
                    else None
                ),
            ),
        )

    async def connect(self, vocabulary: Sequence[str]) -> LiveConnection:
        manager = self._client_factory().aio.live.connect(
            model=self._model, config=self.build_config(vocabulary)
        )
        session = await manager.__aenter__()
        return GeminiLiveConnection(manager, session)  # type: ignore[return-value]
