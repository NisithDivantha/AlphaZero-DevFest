"""Tests for GeminiTranscribeService upload/retry/cleanup behaviour using a fake client."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest
from google.genai import errors, types

from app.services import transcribe_service
from app.services.transcribe_service import GeminiTranscribeService, TranscriptionError


def ok_response() -> SimpleNamespace:
    return SimpleNamespace(
        parts=[
            types.Part(
                audio_transcription=types.Transcription(
                    text="hello", speaker_label="spk_1", start_offset="0s", end_offset="1s"
                )
            )
        ]
    )


class FakeFiles:
    def __init__(self, states: list[str]) -> None:
        self._states = list(states)
        self.deleted: list[str] = []

    def upload(self, *, file: str, config: dict) -> SimpleNamespace:
        assert config["mime_type"] == "audio/flac"
        return SimpleNamespace(name="files/abc", state=SimpleNamespace(name=self._states.pop(0)))

    def get(self, *, name: str) -> SimpleNamespace:
        return SimpleNamespace(name=name, state=SimpleNamespace(name=self._states.pop(0)))

    def delete(self, *, name: str) -> None:
        self.deleted.append(name)


class FakeModels:
    def __init__(self, outcomes: list[object]) -> None:
        self._outcomes = list(outcomes)
        self.config: types.GenerateContentConfig | None = None

    def generate_content(self, *, model: str, contents: list, config) -> object:
        self.config = config
        outcome = self._outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def make_service(files: FakeFiles, models: FakeModels, **kwargs) -> GeminiTranscribeService:
    client = SimpleNamespace(files=files, models=models)
    return GeminiTranscribeService(
        lambda: client, retry_base_delay_sec=0.0, poll_interval_sec=0.0, **kwargs
    )


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(transcribe_service.time, "sleep", lambda _s: None)
    monkeypatch.setattr("app.services.retry.time.sleep", lambda _s: None)


def test_waits_for_processing_enables_diarization_and_cleans_up(tmp_path: Path) -> None:
    files = FakeFiles(["PROCESSING", "ACTIVE"])
    models = FakeModels([ok_response()])
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")

    segments = make_service(files, models, language_codes=["si-LK"]).transcribe(audio)

    assert [s.text for s in segments] == ["hello"]
    cfg = models.config.audio_transcription_config
    assert cfg.diarization is True and cfg.language_codes == ["si-LK"]
    assert files.deleted == ["files/abc"]


def test_transient_generation_error_is_retried(tmp_path: Path) -> None:
    files = FakeFiles(["ACTIVE"])
    models = FakeModels([RuntimeError("503"), ok_response()])
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")
    assert len(make_service(files, models).transcribe(audio)) == 1


def test_persistent_failure_raises_transcription_error_and_still_deletes_upload(
    tmp_path: Path,
) -> None:
    files = FakeFiles(["ACTIVE"])
    models = FakeModels([RuntimeError("down")] * 3)
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")
    with pytest.raises(TranscriptionError):
        make_service(files, models).transcribe(audio)
    assert files.deleted == ["files/abc"]


def test_failed_upload_processing_raises(tmp_path: Path) -> None:
    files = FakeFiles(["FAILED"])
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")
    with pytest.raises(TranscriptionError, match="processing failed"):
        make_service(files, FakeModels([])).transcribe(audio)
    assert files.deleted == ["files/abc"]


def api_error(code: int) -> errors.APIError:
    return errors.APIError(code, {"error": {"code": code, "message": "x", "status": "X"}})


def test_word_timestamps_and_hints_are_sent_by_default(tmp_path: Path) -> None:
    files, models = FakeFiles(["ACTIVE"]), FakeModels([ok_response()])
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")
    make_service(files, models, language_codes=["si-LK", "en-US"]).transcribe(audio)
    cfg = models.config.audio_transcription_config
    assert cfg.diarization is True and cfg.word_timestamp is True
    assert cfg.language_codes == ["si-LK", "en-US"]


@pytest.mark.parametrize("code", [400, 403, 404])
def test_permanent_client_errors_are_not_retried(tmp_path: Path, code: int) -> None:
    files = FakeFiles(["ACTIVE"])
    models = FakeModels([api_error(code), ok_response(), ok_response()])
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")
    with pytest.raises(TranscriptionError):
        make_service(files, models).transcribe(audio)
    assert len(models._outcomes) == 2  # exactly one call was made


@pytest.mark.parametrize("code", [429, 500, 503])
def test_rate_limits_and_server_errors_are_retried(tmp_path: Path, code: int) -> None:
    files = FakeFiles(["ACTIVE"])
    models = FakeModels([api_error(code), ok_response()])
    audio = tmp_path / "a.flac"
    audio.write_bytes(b"x")
    assert len(make_service(files, models).transcribe(audio)) == 1
