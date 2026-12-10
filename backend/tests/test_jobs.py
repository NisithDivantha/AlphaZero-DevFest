"""Tests for the persistent job state machine."""

from __future__ import annotations

from pathlib import Path

import pytest

from app.models.schemas import FacilitatorPulse, FinalMeetingReport
from app.services.database import Database
from app.services.jobs import INTERRUPTED_MESSAGE, FinalizeParams, JobStore
from app.services.session_store import SessionStore


@pytest.fixture()
def jobs(tmp_path: Path) -> tuple[JobStore, str]:
    db = Database(tmp_path / "t.db")
    session_id = SessionStore(db).create_session().session_id
    return JobStore(db), session_id


def report() -> FinalMeetingReport:
    return FinalMeetingReport(
        title="T",
        facilitator=FacilitatorPulse(
            executive_summary=[], decisions=[], open_questions=[], action_items=[],
            agenda_updates=[], language_mix="en",
        ),
        clean_transcript=[],
        follow_up_email="mail",
        markdown_export="md",
        warnings=["w"],
    )


def test_create_starts_queued_with_params_round_tripped(jobs: tuple[JobStore, str]) -> None:
    store, sid = jobs
    job = store.create(sid, FinalizeParams(remote_audio_path="/a/remote.webm", title="Hi"))

    fetched = store.get(job.job_id)
    assert fetched is not None
    assert (fetched.status, fetched.stage) == ("queued", "queued")
    assert fetched.params.remote_audio_path == "/a/remote.webm" and fetched.params.title == "Hi"
    assert store.get("missing") is None


def test_claim_succeeds_once_and_progress_only_applies_while_running(
    jobs: tuple[JobStore, str],
) -> None:
    store, sid = jobs
    job_id = store.create(sid, FinalizeParams()).job_id

    store.update_progress(job_id, "transcribing", 1, 3)  # ignored: still queued
    assert store.get(job_id).stage == "queued"  # type: ignore[union-attr]

    assert store.claim(job_id) is True
    assert store.claim(job_id) is False  # no double execution
    store.update_progress(job_id, "transcribing", 2, 3)
    running = store.get(job_id)
    assert running is not None
    assert (running.status, running.stage, running.progress_current, running.progress_total) == (
        "running", "transcribing", 2, 3,
    )


def test_succeed_stores_report_and_response_exposes_it(jobs: tuple[JobStore, str]) -> None:
    store, sid = jobs
    job_id = store.create(sid, FinalizeParams()).job_id
    store.claim(job_id)
    store.succeed(job_id, report())

    response = store.get(job_id).to_response()  # type: ignore[union-attr]
    assert response.status == "succeeded" and response.report is not None
    assert response.report.warnings == ["w"]


def test_only_failed_jobs_can_be_requeued_and_requeue_resets_progress(
    jobs: tuple[JobStore, str],
) -> None:
    store, sid = jobs
    job_id = store.create(sid, FinalizeParams()).job_id
    assert store.requeue(job_id) is False  # queued, not failed

    store.claim(job_id)
    store.update_progress(job_id, "transcribing", 2, 3)
    store.fail(job_id, "boom")
    failed = store.get(job_id)
    assert failed is not None and failed.status == "failed" and failed.error == "boom"

    assert store.requeue(job_id) is True
    requeued = store.get(job_id)
    assert requeued is not None
    assert (requeued.status, requeued.progress_current, requeued.error) == ("queued", 0, None)


def test_mark_interrupted_fails_only_unfinished_jobs(jobs: tuple[JobStore, str]) -> None:
    store, sid = jobs
    queued = store.create(sid, FinalizeParams()).job_id
    running = store.create(sid, FinalizeParams()).job_id
    done = store.create(sid, FinalizeParams()).job_id
    store.claim(running)
    store.claim(done)
    store.succeed(done, report())

    assert store.mark_interrupted() == 2
    assert store.get(queued).error == INTERRUPTED_MESSAGE  # type: ignore[union-attr]
    assert store.get(running).status == "failed"  # type: ignore[union-attr]
    assert store.get(done).status == "succeeded"  # type: ignore[union-attr]
