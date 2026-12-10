"""FastAPI application and API endpoints for Bilingual Google Meet AI Facilitator."""

from __future__ import annotations

import logging
import shutil
from pathlib import Path
from typing import Annotated
from uuid import uuid4

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile, WebSocket
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware

from app.captions_ws import serve_captions
from app.config import Settings, get_settings
from app.container import (
    get_gemini_service,
    get_job_runner,
    get_job_store,
    get_live_config,
    get_live_engine,
    get_pipeline,  # noqa: F401  (re-exported for tests and tooling)
    get_session_store,
)
from app.models.schemas import (
    AskRequest,
    AskResponse,
    FacilitatorPulse,
    InsightLanguage,
    JobResponse,
    PulseRequest,
    SessionCreateRequest,
    SessionResponse,
    SessionSetupUpdateRequest,
    SpeakerEventsRequest,
    SpeakerEventsResponse,
    TrackType,
    TranscribeChunkResponse,
)
from app.services.gemini_service import GeminiService
from app.services.job_runner import FinalizeJobRunner
from app.services.jobs import FinalizeParams, JobStore
from app.services.live_captions import LiveConfig, LiveEngine
from app.services.session_store import MeetingSession, SessionStore

load_dotenv(override=True)

logger = logging.getLogger(__name__)

app = FastAPI(
    title="Bilingual Google Meet AI Facilitator API",
    version="0.1.0",
    description=(
        "Dual-stream English, Sinhala, and Sinhala-English code-switched "
        "meeting transcription and live AI facilitator backend."
    ),
)

app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=r"^(chrome-extension://.*|http://localhost(:\d+)?|http://127\.0\.0\.1(:\d+)?)$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

logger = logging.getLogger(__name__)

def _require_session(store: SessionStore, session_id: str) -> MeetingSession:
    session = store.get_session(session_id)
    if session is None:
        raise HTTPException(status_code=404, detail=f"Session '{session_id}' not found")
    return session


def _to_session_response(session: MeetingSession) -> SessionResponse:
    return SessionResponse(
        session_id=session.session_id,
        title=session.title,
        local_speaker_name=session.local_speaker_name,
        agenda=session.agenda,
        keywords=session.keywords,
        created_at=session.created_at,
    )


@app.get("/health")
async def health_check() -> dict[str, str]:
    """Return service health status."""
    return {"status": "ok", "service": "bilingual-meet-facilitator"}


@app.post("/api/sessions", response_model=SessionResponse, status_code=201)
async def create_session(
    payload: SessionCreateRequest,
    store: Annotated[SessionStore, Depends(get_session_store)],
) -> SessionResponse:
    """Create a new meeting session with optional agenda, keywords, and local speaker name."""
    session = store.create_session(
        title=payload.title,
        agenda_topics=payload.agenda,
        keywords=payload.keywords,
        local_speaker_name=payload.local_speaker_name,
    )
    return _to_session_response(session)


@app.get("/api/sessions/{session_id}", response_model=SessionResponse)
async def get_session(
    session_id: str,
    store: Annotated[SessionStore, Depends(get_session_store)],
) -> SessionResponse:
    """Fetch metadata and agenda state for an existing session."""
    session = _require_session(store, session_id)
    return _to_session_response(session)


@app.patch("/api/sessions/{session_id}/setup", response_model=SessionResponse)
async def update_session_setup(
    session_id: str,
    payload: SessionSetupUpdateRequest,
    store: Annotated[SessionStore, Depends(get_session_store)],
) -> SessionResponse:
    """Update agenda items, keywords, or local speaker name for an active session."""
    updated = store.update_setup(
        session_id,
        title=payload.title,
        agenda_topics=payload.agenda,
        keywords=payload.keywords,
        local_speaker_name=payload.local_speaker_name,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail=f"Session '{session_id}' not found")
    return _to_session_response(updated)


@app.post("/api/sessions/{session_id}/speaker-events", response_model=SpeakerEventsResponse)
async def ingest_speaker_events(
    session_id: str,
    payload: SpeakerEventsRequest,
    store: Annotated[SessionStore, Depends(get_session_store)],
) -> SpeakerEventsResponse:
    """Ingest batched Google Meet DOM active-speaker and overlap intervals."""
    session = store.add_speaker_intervals(
        session_id,
        payload.intervals,
        local_speaker_name=payload.local_speaker_name,
        participants=payload.participants,
    )
    if session is None:
        raise HTTPException(status_code=404, detail=f"Session '{session_id}' not found")
    return SpeakerEventsResponse(
        session_id=session_id,
        accepted=len(payload.intervals),
        total_intervals=session.total_intervals,
    )


@app.post(
    "/api/sessions/{session_id}/transcribe-chunk",
    response_model=TranscribeChunkResponse,
)
async def transcribe_chunk(
    session_id: str,
    audio: Annotated[UploadFile, File(...)],
    track: Annotated[TrackType, Form(...)],
    chunk_start_sec: Annotated[float, Form(ge=0.0)],
    store: Annotated[SessionStore, Depends(get_session_store)],
    gemini: Annotated[GeminiService, Depends(get_gemini_service)],
) -> TranscribeChunkResponse:
    """Transcribe a standalone 15-second local or remote audio chunk and merge chronologically."""
    session = _require_session(store, session_id)
    audio_bytes = await audio.read()
    if not audio_bytes:
        return TranscribeChunkResponse(
            session_id=session_id,
            track=track,
            chunk_start_sec=chunk_start_sec,
            segments=[],
            total_segments=session.total_segments,
        )

    mime_type = audio.content_type or "audio/webm"
    clips_received = store.record_clip(session_id)

    recent_context = store.get_recent_context(session_id, limit=2)
    matching_intervals = store.get_intervals_for_window(
        session_id,
        start_sec=chunk_start_sec,
        end_sec=chunk_start_sec + 15.0,
    )

    try:
        new_segments = gemini.transcribe_audio_chunk(
            audio_bytes=audio_bytes,
            mime_type=mime_type,
            track=track,
            chunk_start_sec=chunk_start_sec,
            recent_context=recent_context,
            keywords=session.keywords,
            speaker_intervals=matching_intervals,
            local_speaker_name=session.local_speaker_name,
            participants=session.participants,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini transcription failed: {exc}") from exc

    chunk_tokens = max(0, int(getattr(gemini, "last_usage_tokens", 0) or 0))
    total_tokens = store.add_tokens(session_id, chunk_tokens)

    merged = store.add_transcript_segments(session_id, new_segments)
    return TranscribeChunkResponse(
        session_id=session_id,
        track=track,
        chunk_start_sec=chunk_start_sec,
        segments=merged,
        total_segments=store.count_segments(session_id),
        tokens_used=chunk_tokens,
        total_tokens_used=total_tokens,
        clips_sent=clips_received,
    )


@app.post("/api/sessions/{session_id}/pulse", response_model=FacilitatorPulse)
async def generate_pulse(
    session_id: str,
    store: Annotated[SessionStore, Depends(get_session_store)],
    gemini: Annotated[GeminiService, Depends(get_gemini_service)],
    payload: PulseRequest | None = None,
) -> FacilitatorPulse:
    """Generate or refresh structured FacilitatorPulse insights in the selected output language."""
    session = _require_session(store, session_id)
    output_language: InsightLanguage = payload.output_language if payload else "Bilingual"

    try:
        pulse = gemini.generate_facilitator_pulse(
            title=session.title,
            transcript=store.get_transcript(session_id),
            agenda=session.agenda,
            keywords=session.keywords,
            output_language=output_language,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=502,
            detail=f"Gemini pulse generation failed: {exc}",
        ) from exc

    store.update_pulse(session_id, pulse)
    return pulse


@app.post("/api/sessions/{session_id}/ask", response_model=AskResponse)
async def ask_meeting(
    session_id: str,
    payload: AskRequest,
    store: Annotated[SessionStore, Depends(get_session_store)],
    gemini: Annotated[GeminiService, Depends(get_gemini_service)],
) -> AskResponse:
    """Answer an English, Sinhala, or Singlish question grounded in the meeting transcript."""
    session = _require_session(store, session_id)

    try:
        return gemini.answer_meeting_question(
            question=payload.question,
            transcript=store.get_transcript(session_id),
            latest_pulse=session.latest_pulse,
            output_language=payload.output_language,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini Q&A failed: {exc}") from exc


def _save_upload(upload: UploadFile | None, dest: Path) -> Path | None:
    """Stream an upload to disk (never fully in RAM). Returns None for a missing/empty file."""
    if upload is None:
        return None
    with dest.open("wb") as out:
        shutil.copyfileobj(upload.file, out)
    if dest.stat().st_size == 0:
        dest.unlink()
        return None
    return dest


@app.post(
    "/api/sessions/{session_id}/finalize",
    response_model=JobResponse,
    status_code=202,
)
def finalize_session(
    session_id: str,
    store: Annotated[SessionStore, Depends(get_session_store)],
    jobs: Annotated[JobStore, Depends(get_job_store)],
    runner: Annotated[FinalizeJobRunner, Depends(get_job_runner)],
    settings: Annotated[Settings, Depends(get_settings)],
    remote_audio: Annotated[UploadFile | None, File()] = None,
    local_audio: Annotated[UploadFile | None, File()] = None,
    remote_audio_offset_sec: Annotated[float, Form(ge=0.0)] = 0.0,
    local_audio_offset_sec: Annotated[float, Form(ge=0.0)] = 0.0,
    output_language: Annotated[InsightLanguage, Form()] = "Bilingual",
    title: Annotated[str | None, Form()] = None,
) -> JobResponse:
    """Save the meeting recordings and start the final transcript job.

    Returns immediately with a job to poll at ``GET /api/jobs/{job_id}``.
    ``*_audio_offset_sec`` is the session time of each recording's first sample, so audio
    and DOM speaker events share one timeline.
    """
    _require_session(store, session_id)

    upload_dir = settings.audio_dir / uuid4().hex[:12]
    upload_dir.mkdir(parents=True, exist_ok=True)
    try:
        remote_path = _save_upload(remote_audio, upload_dir / "remote.webm")
        local_path = _save_upload(local_audio, upload_dir / "local.webm")
    except Exception:
        shutil.rmtree(upload_dir, ignore_errors=True)
        raise
    if remote_path is None and local_path is None:
        shutil.rmtree(upload_dir, ignore_errors=True)  # nothing to keep

    job = jobs.create(
        session_id,
        FinalizeParams(
            remote_audio_path=str(remote_path) if remote_path else None,
            local_audio_path=str(local_path) if local_path else None,
            remote_audio_offset_sec=remote_audio_offset_sec,
            local_audio_offset_sec=local_audio_offset_sec,
            output_language=output_language,
            title=title.strip() if title and title.strip() else None,
        ),
    )
    runner.submit(job.job_id)
    return job.to_response()


@app.get("/api/jobs/{job_id}", response_model=JobResponse)
def get_job(job_id: str, jobs: Annotated[JobStore, Depends(get_job_store)]) -> JobResponse:
    """Poll a finalize job. ``report`` is set once ``status`` is ``succeeded``."""
    job = jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
    return job.to_response()


@app.post("/api/jobs/{job_id}/retry", response_model=JobResponse, status_code=202)
def retry_job(
    job_id: str,
    jobs: Annotated[JobStore, Depends(get_job_store)],
    runner: Annotated[FinalizeJobRunner, Depends(get_job_runner)],
) -> JobResponse:
    """Re-run a failed job from its saved audio."""
    if jobs.get(job_id) is None:
        raise HTTPException(status_code=404, detail=f"Job '{job_id}' not found")
    if not jobs.requeue(job_id):
        raise HTTPException(status_code=409, detail="Only failed jobs can be retried")
    runner.submit(job_id)
    job = jobs.get(job_id)
    assert job is not None
    return job.to_response()


@app.websocket("/ws/sessions/{session_id}/captions")
async def captions_socket(
    websocket: WebSocket,
    session_id: str,
    store: Annotated[SessionStore, Depends(get_session_store)],
    engine: Annotated[LiveEngine, Depends(get_live_engine)],
    cfg: Annotated[LiveConfig, Depends(get_live_config)],
) -> None:
    """Live captions: stream PCM in, receive interim and final captions (see captions_ws)."""
    meeting = await run_in_threadpool(store.get_session, session_id)
    if meeting is None:
        await websocket.close(code=4404, reason="Unknown session")
        return
    await serve_captions(websocket, meeting, engine, store, cfg)
