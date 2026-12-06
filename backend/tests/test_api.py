"""API and unit tests for the Bilingual Google Meet AI Facilitator backend."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.main import app, get_gemini_service, get_session_store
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
from app.services.gemini_service import build_markdown_report, sanitize_sinhala_english_text
from app.services.session_store import SessionStore


class FakeGeminiService:
    """Deterministic mock for GeminiService covering chunks, pulse, Q&A, and finalization."""

    def __init__(self) -> None:
        self.last_intervals: list[SpeakerInterval] = []
        self.last_audio_len: int = 0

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

    def finalize_meeting(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        agenda: list[AgendaItem],
        keywords: list[str],
        speaker_intervals: list[SpeakerInterval],
        audio_bytes: bytes | None = None,
        audio_mime_type: str = "audio/webm",
        output_language: InsightLanguage = "Bilingual",
    ) -> FinalMeetingReport:
        self.last_audio_len = len(audio_bytes) if audio_bytes else 0
        pulse = self.generate_facilitator_pulse(
            title=title,
            transcript=transcript,
            agenda=agenda,
            keywords=keywords,
            output_language=output_language,
        )
        clean_transcript = transcript or [
            TranscriptSegment(
                id="demo-1",
                timestamp_sec=2.0,
                speaker="Kavindi",
                track="remote",
                text="අපි demo audio එක successfully analyze කළා.",
                is_overlap=False,
                overlap_speakers=[],
            )
        ]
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
        )


@pytest.fixture()
def client_and_fakes() -> tuple[TestClient, SessionStore, FakeGeminiService]:
    store = SessionStore()
    fake_gemini = FakeGeminiService()
    app.dependency_overrides[get_session_store] = lambda: store
    app.dependency_overrides[get_gemini_service] = lambda: fake_gemini
    with TestClient(app) as client:
        yield client, store, fake_gemini
    app.dependency_overrides.clear()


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
    assert session.speaker_intervals[0].start_sec == 1.0
    assert session.speaker_intervals[1].is_overlap is True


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
    assert [seg.timestamp_sec for seg in session.transcript] == [10.5, 11.5]
    assert session.transcript[0].track == "local"
    assert session.transcript[1].track == "remote"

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


def test_finalize_with_demo_audio_upload_and_missing_session_404(
    client_and_fakes: tuple[TestClient, SessionStore, FakeGeminiService],
) -> None:
    client, _, fake_gemini = client_and_fakes

    session_id = client.post(
        "/api/sessions",
        json={"title": "Demo Call", "agenda": ["Q&A"]},
    ).json()["session_id"]

    finalize_resp = client.post(
        f"/api/sessions/{session_id}/finalize",
        files={"audio": ("demo-call.mp3", b"ID3-mock-mp3-payload", "audio/mpeg")},
        data={"output_language": "English"},
    )
    assert finalize_resp.status_code == 200
    report = finalize_resp.json()
    assert fake_gemini.last_audio_len == len(b"ID3-mock-mp3-payload")
    assert report["title"] == "Demo Call"
    assert "## Decisions" in report["markdown_export"]
    assert "Subject: Follow-up" in report["follow_up_email"]

    missing_resp = client.post("/api/sessions/does-not-exist/pulse")
    assert missing_resp.status_code == 404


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
