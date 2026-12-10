"""API and unit tests for the Bilingual Google Meet AI Facilitator backend."""

from __future__ import annotations

from collections.abc import Iterator
from concurrent.futures import Executor, Future
from dataclasses import dataclass
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, get_settings
from app.main import (
    app,
    get_gemini_service,
    get_job_runner,
    get_job_store,
    get_session_store,
)
from app.models.schemas import (
    ActionItem,
    AgendaItem,
    AskCitation,
    AskResponse,
    FacilitatorPulse,
    FinalMeetingReport,
    InsightLanguage,
    SpeakerInterval,
    TrackType,
    TranscriptSegment,
)
from app.services.database import Database
from app.services.finalization import PipelineResult, TrackRecording
from app.services.gemini_service import build_markdown_report, sanitize_sinhala_english_text
from app.services.job_runner import FinalizeJobRunner
from app.services.jobs import JobStore
from app.services.session_store import SessionStore


class FakeGeminiService:
    """Deterministic mock for GeminiService covering chunks, pulse, Q&A, and finalization."""

    def __init__(self) -> None:
        self.last_intervals: list[SpeakerInterval] = []

    def transcribe_audio_chunk(
        self,
        *,
        audio_bytes: bytes,
        mime_type: str,
        track: TrackType,
        chunk_start_sec: float,
        recent_context: list[TranscriptSegment],
        keywords: list[str],
        speaker_intervals: list[SpeakerInterval],
        local_speaker_name: str = "You",
        participants: list[str] | None = None,
    ) -> list[TranscriptSegment]:
        self.last_intervals = list(speaker_intervals)
        if track == "remote":
            return [
                TranscriptSegment(
                    id=f"rem-{int(chunk_start_sec)}",
                    timestamp_sec=chunk_start_sec + 1.5,
                    speaker="Kavindi",
                    track="remote",
                    text="අපි DevFest backend deployment එක Friday 5 PM වලට push කරමු.",
                    is_overlap=True,
                    overlap_speakers=["Kavindi", "Kasun"],
                ),
            ]
        return [
            TranscriptSegment(
                id=f"loc-{int(chunk_start_sec)}",
                timestamp_sec=chunk_start_sec + 0.5,
                speaker=local_speaker_name,
                track="local",
                text="හරි, මම Cloud Run staging pipeline එක අදම test කරලා update එකක් දෙන්නම්.",
                is_overlap=False,
                overlap_speakers=[],
            ),
        ]

    def generate_facilitator_pulse(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        agenda: list[AgendaItem],
        keywords: list[str],
        output_language: InsightLanguage = "Bilingual",
    ) -> FacilitatorPulse:
        updated_agenda = [
            AgendaItem(
                id=item.id,
                topic=item.topic,
                covered=idx == 0,
                notes="Agreed on Friday 5 PM deployment window." if idx == 0 else None,
            )
            for idx, item in enumerate(agenda)
        ]
        return FacilitatorPulse(
            executive_summary=[
                "Team aligned on pushing the DevFest backend deployment on Friday at 5 PM.",
                "Local lead will validate the Cloud Run staging pipeline today.",
            ],
            decisions=["Deploy DevFest backend to production on Friday at 5 PM."],
            open_questions=["Should we freeze feature PRs on Thursday evening?"],
            action_items=[
                ActionItem(
                    task="Test Cloud Run staging pipeline and share status update",
                    owner="Nisith",
                    deadline="Today",
                    status="open",
                )
            ],
            agenda_updates=updated_agenda,
            language_mix=f"Sinhala-English Code-Switched ({output_language})",
        )

    def answer_meeting_question(
        self,
        *,
        question: str,
        transcript: list[TranscriptSegment],
        latest_pulse: FacilitatorPulse | None,
        output_language: InsightLanguage = "Bilingual",
    ) -> AskResponse:
        first_seg = transcript[0]
        return AskResponse(
            answer=(
                "Nisith Cloud Run staging pipeline එක අද test කරලා update එකක් දෙන්න ඕනේ, "
                "සහ Friday 5 PM වලට backend deploy කරන්න decide කළා."
            ),
            citations=[
                AskCitation(
                    segment_id=first_seg.id,
                    timestamp_sec=first_seg.timestamp_sec,
                    speaker=first_seg.speaker,
                    excerpt=first_seg.text,
                )
            ],
            language_detected="Singlish",
        )

    def generate_final_report(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        agenda: list[AgendaItem],
        keywords: list[str],
        output_language: InsightLanguage = "Bilingual",
        warnings: list[str] | None = None,
    ) -> FinalMeetingReport:
        pulse = self.generate_facilitator_pulse(
            title=title,
            transcript=transcript,
            agenda=agenda,
            keywords=keywords,
            output_language=output_language,
        )
        clean_transcript = transcript
        email = (
            f"Subject: Follow-up — {title}\n\n"
            "Hi team,\nWe decided to deploy on Friday at 5 PM.\nThanks!"
        )
        markdown = build_markdown_report(
            title=title,
            facilitator=pulse,
            clean_transcript=clean_transcript,
            follow_up_email=email,
        )
        return FinalMeetingReport(
            title=title,
            facilitator=pulse,
            clean_transcript=clean_transcript,
            follow_up_email=email,
            markdown_export=markdown,
            warnings=list(warnings or []),
        )


class FakePipeline:
    """Records pipeline inputs and returns a fixed final transcript."""

    def __init__(self) -> None:
        self.remote: TrackRecording | None = None
        self.local: TrackRecording | None = None
        self.remote_bytes = b""
        self.kwargs: dict[str, object] = {}
        self.calls = 0
        self.fail_first_calls = 0

    def run(self, *, remote, local, on_progress=None, **kwargs) -> PipelineResult:
        self.calls += 1
        if self.calls <= self.fail_first_calls:
            raise RuntimeError("transcription backend unavailable")
        self.remote, self.local, self.kwargs = remote, local, kwargs
        self.remote_bytes = remote.path.read_bytes() if remote else b""
        if on_progress:
            on_progress("transcribing", 1, 1)
        segment = TranscriptSegment(
            id="seg-00001",
            timestamp_sec=2.0,
            speaker="Kavindi",
            track="remote",
            text="අපි demo audio එක successfully analyze කළා.",
        )
        return PipelineResult(segments=[segment], warnings=["one chunk was skipped"])


class SynchronousExecutor(Executor):
    """Runs submitted work immediately so background jobs are deterministic in tests."""

    def submit(self, fn, /, *args, **kwargs) -> Future:  # type: ignore[override]
        future: Future = Future()
        future.set_result(fn(*args, **kwargs))
        return future


@dataclass
class ApiEnv:
    client: TestClient
    store: SessionStore
    jobs: JobStore
    gemini: FakeGeminiService
    pipeline: FakePipeline
    settings: Settings


@pytest.fixture()
def env(tmp_path: Path) -> Iterator[ApiEnv]:
    settings = Settings(data_dir=tmp_path, keep_audio_on_success=False)
    db = Database(settings.database_path)
    store, jobs = SessionStore(db), JobStore(db)
    gemini, pipeline = FakeGeminiService(), FakePipeline()
    runner = FinalizeJobRunner(
        jobs=jobs, sessions=store, pipeline=pipeline, reports=gemini,
        settings=settings, executor=SynchronousExecutor(),
    )
    app.dependency_overrides[get_session_store] = lambda: store
    app.dependency_overrides[get_job_store] = lambda: jobs
    app.dependency_overrides[get_job_runner] = lambda: runner
    app.dependency_overrides[get_gemini_service] = lambda: gemini
    app.dependency_overrides[get_settings] = lambda: settings
    with TestClient(app) as client:
        yield ApiEnv(client, store, jobs, gemini, pipeline, settings)
    app.dependency_overrides.clear()


@pytest.fixture()
def client_and_fakes(env: ApiEnv) -> tuple[TestClient, SessionStore, FakeGeminiService]:
    return env.client, env.store, env.gemini


def test_health_endpoint(
    client_and_fakes: tuple[TestClient, SessionStore, FakeGeminiService],
) -> None:
    client, _, _ = client_and_fakes
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_session_creation_and_speaker_event_ingestion(
    client_and_fakes: tuple[TestClient, SessionStore, FakeGeminiService],
) -> None:
    client, store, _ = client_and_fakes

    create_resp = client.post(
        "/api/sessions",
        json={
            "title": "DevFest Sprint Sync",
            "agenda": ["Release timeline", "Demo rehearsal"],
            "keywords": ["DevFest", "Cloud Run", "Kavindi", "Kasun"],
            "local_speaker_name": "Nisith",
        },
    )
    assert create_resp.status_code == 201
    created = create_resp.json()
    session_id = created["session_id"]
    assert created["title"] == "DevFest Sprint Sync"
    assert len(created["agenda"]) == 2
    assert created["agenda"][0]["covered"] is False

    events_resp = client.post(
        f"/api/sessions/{session_id}/speaker-events",
        json={
            "intervals": [
                {
                    "start_sec": 12.0,
                    "end_sec": 15.5,
                    "speakers": ["Kavindi", "Kasun"],
                    "is_overlap": True,
                },
                {
                    "start_sec": 1.0,
                    "end_sec": 5.0,
                    "speakers": ["Kavindi"],
                    "is_overlap": False,
                },
            ],
            "local_speaker_name": "Nisith",
        },
    )
    assert events_resp.status_code == 200
    assert events_resp.json()["accepted"] == 2
    assert events_resp.json()["total_intervals"] == 2

    session = store.get_session(session_id)
    assert session is not None
    # Intervals should be sorted chronologically
    intervals = store.get_speaker_intervals(session_id)
    assert intervals[0].start_sec == 1.0
    assert intervals[1].is_overlap is True


def test_dual_stream_chunk_merging_pulse_and_singlish_qa(
    client_and_fakes: tuple[TestClient, SessionStore, FakeGeminiService],
) -> None:
    client, store, fake_gemini = client_and_fakes

    session_id = client.post(
        "/api/sessions",
        json={
            "title": "Bilingual Architecture Review",
            "agenda": ["Deployment schedule", "Testing checklist"],
            "keywords": ["Cloud Run", "DevFest"],
            "local_speaker_name": "Nisith",
        },
    ).json()["session_id"]

    # Ingest DOM overlap interval matching chunk window [10s..25s]
    client.post(
        f"/api/sessions/{session_id}/speaker-events",
        json={
            "intervals": [
                {
                    "start_sec": 10.5,
                    "end_sec": 14.0,
                    "speakers": ["Kavindi", "Kasun"],
                    "is_overlap": True,
                }
            ]
        },
    )

    # Upload remote chunk at t=10s first, then local chunk at t=10s (ts=10.5 < 11.5)
    remote_resp = client.post(
        f"/api/sessions/{session_id}/transcribe-chunk",
        files={"audio": ("remote-10.webm", b"fake-webm-remote-bytes", "audio/webm")},
        data={"track": "remote", "chunk_start_sec": "10.0"},
    )
    assert remote_resp.status_code == 200
    assert len(fake_gemini.last_intervals) == 1
    assert remote_resp.json()["segments"][0]["is_overlap"] is True
    assert "අපි DevFest" in remote_resp.json()["segments"][0]["text"]

    local_resp = client.post(
        f"/api/sessions/{session_id}/transcribe-chunk",
        files={"audio": ("local-10.webm", b"fake-webm-local-bytes", "audio/webm")},
        data={"track": "local", "chunk_start_sec": "10.0"},
    )
    assert local_resp.status_code == 200
    assert local_resp.json()["total_segments"] == 2

    # Confirm chronological merge put local (10.5s) before remote (11.5s)
    session = store.get_session(session_id)
    assert session is not None
    transcript = store.get_transcript(session_id)
    assert [seg.timestamp_sec for seg in transcript] == [10.5, 11.5]
    assert transcript[0].track == "local"
    assert transcript[1].track == "remote"

    # Generate structured FacilitatorPulse
    pulse_resp = client.post(
        f"/api/sessions/{session_id}/pulse",
        json={"output_language": "Bilingual"},
    )
    assert pulse_resp.status_code == 200
    pulse_data = pulse_resp.json()
    assert len(pulse_data["decisions"]) == 1
    assert len(pulse_data["open_questions"]) == 1
    assert pulse_data["action_items"][0]["owner"] == "Nisith"
    assert pulse_data["agenda_updates"][0]["covered"] is True
    assert pulse_data["agenda_updates"][1]["covered"] is False

    # Ask a Singlish question grounded in transcript
    ask_resp = client.post(
        f"/api/sessions/{session_id}/ask",
        json={"question": "Action items monawada?", "output_language": "Bilingual"},
    )
    assert ask_resp.status_code == 200
    ask_data = ask_resp.json()
    assert ask_data["language_detected"] == "Singlish"
    assert len(ask_data["citations"]) == 1


def _create_session(client: TestClient, **body: object) -> str:
    payload = {"title": "Demo Call", "agenda": ["Q&A"], "local_speaker_name": "Dilan", **body}
    return client.post("/api/sessions", json=payload).json()["session_id"]


def _audio_files(settings: Settings) -> list[Path]:
    if not settings.audio_dir.exists():
        return []
    return [p for p in settings.audio_dir.rglob("*") if p.is_file()]


def test_finalize_runs_as_a_job_and_deletes_audio_on_success(env: ApiEnv) -> None:
    session_id = _create_session(env.client)

    resp = env.client.post(
        f"/api/sessions/{session_id}/finalize",
        files={
            "remote_audio": ("remote.webm", b"remote-bytes", "audio/webm"),
            "local_audio": ("local.webm", b"local-bytes", "audio/webm"),
        },
        data={
            "output_language": "English",
            "remote_audio_offset_sec": "1.25",
            "local_audio_offset_sec": "0.75",
        },
    )
    assert resp.status_code == 202
    job_id = resp.json()["job_id"]

    job = env.client.get(f"/api/jobs/{job_id}").json()
    assert job["status"] == "succeeded" and job["stage"] == "done"
    assert job["report"]["title"] == "Demo Call"
    assert job["report"]["warnings"] == ["one chunk was skipped"]
    assert job["report"]["clean_transcript"][0]["speaker"] == "Kavindi"
    assert "Subject: Follow-up" in job["report"]["follow_up_email"]

    pipeline = env.pipeline
    assert pipeline.remote_bytes == b"remote-bytes"
    assert pipeline.remote is not None and pipeline.remote.start_offset_sec == 1.25
    assert pipeline.local is not None and pipeline.local.start_offset_sec == 0.75
    assert pipeline.kwargs["local_speaker_name"] == "Dilan"

    # Final transcript and pulse are persisted on the session; audio is discarded.
    assert [s.speaker for s in env.store.get_transcript(session_id)] == ["Kavindi"]
    session = env.store.get_session(session_id)
    assert session is not None and session.latest_pulse is not None
    assert _audio_files(env.settings) == []


def test_failed_job_keeps_audio_and_can_be_retried(env: ApiEnv) -> None:
    env.pipeline.fail_first_calls = 1
    session_id = _create_session(env.client)
    resp = env.client.post(
        f"/api/sessions/{session_id}/finalize",
        files={"remote_audio": ("remote.webm", b"remote-bytes", "audio/webm")},
    )
    job_id = resp.json()["job_id"]

    failed = env.client.get(f"/api/jobs/{job_id}").json()
    assert failed["status"] == "failed" and "unavailable" in failed["error"]
    assert len(_audio_files(env.settings)) == 1  # kept for the retry

    retry = env.client.post(f"/api/jobs/{job_id}/retry")
    assert retry.status_code == 202
    done = env.client.get(f"/api/jobs/{job_id}").json()
    assert done["status"] == "succeeded" and done["error"] is None
    assert env.pipeline.remote_bytes == b"remote-bytes"
    assert _audio_files(env.settings) == []


def test_finalize_without_audio_runs_and_unknown_ids_return_404_or_409(env: ApiEnv) -> None:
    session_id = _create_session(env.client, title="No Audio")
    resp = env.client.post(f"/api/sessions/{session_id}/finalize")
    assert resp.status_code == 202
    job_id = resp.json()["job_id"]
    assert env.pipeline.remote is None and env.pipeline.local is None
    assert env.client.get(f"/api/jobs/{job_id}").json()["status"] == "succeeded"

    assert env.client.post("/api/sessions/does-not-exist/finalize").status_code == 404
    assert env.client.get("/api/jobs/nope").status_code == 404
    assert env.client.post("/api/jobs/nope/retry").status_code == 404
    assert env.client.post(f"/api/jobs/{job_id}/retry").status_code == 409


def test_sanitize_sinhala_english_text_blocks_other_scripts() -> None:
    bilingual = "අපි ශ්‍රී ලංකාවේ DevFest backend deployment එක Friday 5 PM වලට push කරමු!"
    assert sanitize_sinhala_english_text(bilingual) == bilingual

    # Pure foreign-script hallucinations (Tamil / Hindi / Chinese) should be dropped
    assert sanitize_sinhala_english_text("வணக்கம் நண்பர்களே") == ""
    assert sanitize_sinhala_english_text("नमस्ते दोस्तों") == ""
    assert sanitize_sinhala_english_text("你好世界") == ""

    # Stray foreign-script tokens mixed into valid bilingual speech should be stripped
    assert (
        sanitize_sinhala_english_text("We will deploy Friday வணக்கம் to Cloud Run.")
        == "We will deploy Friday to Cloud Run."
    )
