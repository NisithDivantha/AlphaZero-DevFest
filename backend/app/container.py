"""Lazily constructed, process-wide services (FastAPI dependency providers).

Nothing here touches the filesystem or network at import time; each provider builds its
service on first use. Tests override these providers via ``app.dependency_overrides``.
"""

from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache

from pydantic import BaseModel

from app.config import get_settings
from app.services.consolidation import TranscriptConsolidator
from app.services.database import Database
from app.services.finalization import TranscriptPipeline
from app.services.gemini_live import GeminiLiveEngine
from app.services.gemini_service import GeminiService
from app.services.job_runner import FinalizeJobRunner
from app.services.jobs import JobStore
from app.services.live_captions import LiveConfig, LiveEngine
from app.services.session_store import SessionStore
from app.services.transcribe_service import GeminiTranscribeService

# Transcription is network-bound, but the Gemini quota is shared: keep concurrency small.
_MAX_CONCURRENT_JOBS = 2


@lru_cache(maxsize=1)
def get_database() -> Database:
    return Database(get_settings().database_path)


@lru_cache(maxsize=1)
def get_session_store() -> SessionStore:
    return SessionStore(get_database())


@lru_cache(maxsize=1)
def get_job_store() -> JobStore:
    store = JobStore(get_database())
    store.mark_interrupted()  # jobs left running by a previous process can never finish
    return store


@lru_cache(maxsize=1)
def get_gemini_service() -> GeminiService:
    return GeminiService()


_DEFAULT_LANGUAGE_CODES = ("en-US", "si-LK")


def _parse_language_codes(env_var: str) -> list[str]:
    raw = os.getenv(env_var, "").strip()
    if not raw:
        return list(_DEFAULT_LANGUAGE_CODES)
    return [code.strip() for code in raw.split(",") if code.strip()]


@lru_cache(maxsize=1)
def get_pipeline() -> TranscriptPipeline:
    gemini = get_gemini_service()
    transcriber = GeminiTranscribeService(
        gemini.get_client,
        model=os.getenv("FINAL_TRANSCRIBE_MODEL", "").strip() or "gemini-3.5-transcribe",
        language_codes=_parse_language_codes("TRANSCRIBE_LANGUAGE_CODES"),
        word_timestamps=os.getenv("TRANSCRIBE_WORD_TIMESTAMPS", "true").strip().lower() != "false",
    )
    consolidation_model = os.getenv("CONSOLIDATION_MODEL", "").strip() or "gemini-3.5-flash-lite"

    def generate[T: BaseModel](*, system: str, prompt: str, schema: type[T]) -> T:
        return gemini.generate_structured(
            system=system, prompt=prompt, schema=schema, model=consolidation_model
        )

    return TranscriptPipeline(transcriber, TranscriptConsolidator(generate))


@lru_cache(maxsize=1)
def get_job_runner() -> FinalizeJobRunner:
    return FinalizeJobRunner(
        jobs=get_job_store(),
        sessions=get_session_store(),
        pipeline=get_pipeline(),
        reports=get_gemini_service(),
        settings=get_settings(),
        executor=ThreadPoolExecutor(
            max_workers=_MAX_CONCURRENT_JOBS, thread_name_prefix="finalize"
        ),
    )


@lru_cache(maxsize=1)
def get_live_engine() -> LiveEngine:
    return GeminiLiveEngine(
        get_gemini_service().get_client,
        model=os.getenv("LIVE_TRANSCRIBE_MODEL", "").strip() or "gemini-3.5-transcribe-live",
        language_codes=_parse_language_codes("LIVE_LANGUAGE_CODES"),
    )


@lru_cache(maxsize=1)
def get_live_config() -> LiveConfig:
    """Rotation thresholds can be shortened to exercise session rotation without waiting."""
    defaults = LiveConfig()
    return LiveConfig(
        rotate_soft_sec=float(os.getenv("LIVE_ROTATE_SOFT_SEC") or defaults.rotate_soft_sec),
        rotate_hard_sec=float(os.getenv("LIVE_ROTATE_HARD_SEC") or defaults.rotate_hard_sec),
    )
