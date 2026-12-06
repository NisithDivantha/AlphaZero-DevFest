"""FastAPI application and API endpoints for Bilingual Google Meet AI Facilitator."""

from __future__ import annotations

from typing import Annotated

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

from app.models.schemas import (
    AskRequest,
    AskResponse,
    FacilitatorPulse,
    FinalMeetingReport,
    InsightLanguage,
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
from app.services.session_store import MeetingSession, SessionStore

load_dotenv(override=True)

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

_session_store = SessionStore()
_gemini_service = GeminiService()


def get_session_store() -> SessionStore:
    """Dependency provider for the in-memory SessionStore."""
    return _session_store


def get_gemini_service() -> GeminiService:
    """Dependency provider for the GeminiService."""
    return _gemini_service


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
        total_intervals=len(session.speaker_intervals),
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
            total_segments=len(session.transcript),
        )

    mime_type = audio.content_type or "audio/webm"
    store.add_audio_chunk(
        session_id,
        track=track,
        chunk_start_sec=chunk_start_sec,
        mime_type=mime_type,
        data=audio_bytes,
    )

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
    session.total_tokens_used += chunk_tokens

    merged = store.add_transcript_segments(session_id, new_segments)
    return TranscribeChunkResponse(
        session_id=session_id,
        track=track,
        chunk_start_sec=chunk_start_sec,
        segments=merged,
        total_segments=len(session.transcript),
        tokens_used=chunk_tokens,
        total_tokens_used=session.total_tokens_used,
        clips_sent=len(session.audio_chunks),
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
            transcript=session.transcript,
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
            transcript=session.transcript,
            latest_pulse=session.latest_pulse,
            output_language=payload.output_language,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini Q&A failed: {exc}") from exc


@app.post("/api/sessions/{session_id}/finalize", response_model=FinalMeetingReport)
async def finalize_session(
    session_id: str,
    store: Annotated[SessionStore, Depends(get_session_store)],
    gemini: Annotated[GeminiService, Depends(get_gemini_service)],
    audio: Annotated[UploadFile | None, File()] = None,
    output_language: Annotated[InsightLanguage, Form()] = "Bilingual",
    title: Annotated[str | None, Form()] = None,
) -> FinalMeetingReport:
    """Finalize meeting with full audio (or uploaded demo audio) via Gemini File API."""
    session = _require_session(store, session_id)

    audio_bytes: bytes | None = None
    audio_mime_type = "audio/webm"
    if audio is not None:
        uploaded_bytes = await audio.read()
        if uploaded_bytes:
            audio_bytes = uploaded_bytes
            audio_mime_type = audio.content_type or "audio/webm"
    else:
        combined = store.get_combined_audio(session_id)
        if combined is not None:
            audio_bytes, audio_mime_type = combined

    report_title = title.strip() if title and title.strip() else session.title

    try:
        report = gemini.finalize_meeting(
            title=report_title,
            transcript=session.transcript,
            agenda=session.agenda,
            keywords=session.keywords,
            speaker_intervals=session.speaker_intervals,
            audio_bytes=audio_bytes,
            audio_mime_type=audio_mime_type,
            output_language=output_language,
        )
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gemini finalization failed: {exc}") from exc

    if report.clean_transcript:
        session.transcript = report.clean_transcript
    store.update_pulse(session_id, report.facilitator)
    return report
