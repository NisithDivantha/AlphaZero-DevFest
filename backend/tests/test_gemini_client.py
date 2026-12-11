"""The Gemini client must target v1beta, where the transcribe and live models exist."""

from __future__ import annotations

import pytest

from app.services.gemini_service import GeminiService


def api_version(service: GeminiService) -> str:
    return service.get_client()._api_client._http_options.api_version


def test_client_defaults_to_v1beta(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GEMINI_API_VERSION", raising=False)
    assert api_version(GeminiService(api_key="test-key")) == "v1beta"


def test_api_version_is_configurable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("GEMINI_API_VERSION", "v1alpha")
    assert api_version(GeminiService(api_key="test-key")) == "v1alpha"


def test_missing_api_key_raises_a_clear_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    with pytest.raises(RuntimeError, match="GEMINI_API_KEY"):
        GeminiService(api_key="").get_client()


def test_live_rotation_thresholds_can_be_shortened_from_the_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.container import get_live_config

    get_live_config.cache_clear()
    monkeypatch.setenv("LIVE_ROTATE_SOFT_SEC", "45")
    monkeypatch.setenv("LIVE_ROTATE_HARD_SEC", "60")
    cfg = get_live_config()
    assert (cfg.rotate_soft_sec, cfg.rotate_hard_sec) == (45.0, 60.0)

    get_live_config.cache_clear()
    monkeypatch.delenv("LIVE_ROTATE_SOFT_SEC")
    monkeypatch.delenv("LIVE_ROTATE_HARD_SEC")
    assert get_live_config().rotate_soft_sec == 480.0
    get_live_config.cache_clear()
