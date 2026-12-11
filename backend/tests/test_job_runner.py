"""Tests for background job execution, retention, and failure handling."""

from __future__ import annotations

import sqlite3
from concurrent.futures import Executor, Future
from pathlib import Path

import pytest

from app.config import Settings
from app.models.schemas import FacilitatorPulse, FinalMeetingReport, TranscriptSegment
from app.services.database import Database
from app.services.finalization import PipelineResult
from app.services.job_runner import FinalizeJobRunner
from app.services.jobs import FinalizeParams, JobStore
from app.services.session_store import SessionStore


class InlineExecutor(Executor):
    def submit(self, fn, /, *args, **kwargs) -> Future:  # type: ignore[override]
        future: Future = Future()
        future.set_result(fn(*args, **kwargs))
        return future


class StubPipeline:
    def __init__(self, error: Exception | None = None) -> None:
        self.error = error
        self.calls = 0

    def run(self, *, on_progress=None, **_kwargs) -> PipelineResult:
        self.calls += 1
        if on_progress:
            on_progress("transcribing", 1, 2)
        if self.error:
            raise self.error
        seg = TranscriptSegment(
            id="seg-00001", timestamp_sec=0, speaker="A", track="remote", text="hi"
        )
        return PipelineResult(segments=[seg])


class StubReports:
    def generate_final_report(
        self, *, transcript, title, warnings=None, **_kw
    ) -> FinalMeetingReport:
        return FinalMeetingReport(
            title=title,
            facilitator=FacilitatorPulse(
                executive_summary=[], decisions=[], open_questions=[], action_items=[],
                agenda_updates=[], language_mix="en",
            ),
            clean_transcript=transcript,
            follow_up_email="",
            markdown_export="",
            warnings=warnings or [],
        )


class Env:
    def __init__(self, tmp_path: Path, *, keep_audio: bool = False, error: Exception | None = None):
        self.settings = Settings(data_dir=tmp_path, keep_audio_on_success=keep_audio)
        db = Database(self.settings.database_path)
        self.sessions, self.jobs = SessionStore(db), JobStore(db)
        self.session_id = self.sessions.create_session().session_id
        self.pipeline = StubPipeline(error)
        self.runner = FinalizeJobRunner(
            jobs=self.jobs, sessions=self.sessions, pipeline=self.pipeline,
            reports=StubReports(), settings=self.settings, executor=InlineExecutor(),
        )

    def upload(self, name: str = "up1") -> Path:
        directory = self.settings.audio_dir / name
        directory.mkdir(parents=True)
        path = directory / "remote.webm"
        path.write_bytes(b"audio")
        return path

    def submit(self, params: FinalizeParams) -> str:
        job_id = self.jobs.create(self.session_id, params).job_id
        self.runner.submit(job_id)
        return job_id


def test_success_discards_only_that_uploads_directory(tmp_path: Path) -> None:
    env = Env(tmp_path)
    mine, other = env.upload("mine"), env.upload("other")

    job_id = env.submit(FinalizeParams(remote_audio_path=str(mine)))

    assert env.jobs.get(job_id).status == "succeeded"  # type: ignore[union-attr]
    assert not mine.parent.exists() and other.exists()
    assert not (env.settings.work_dir / job_id).exists()


def test_keep_audio_on_success_flag_retains_files(tmp_path: Path) -> None:
    env = Env(tmp_path, keep_audio=True)
    audio = env.upload()
    env.submit(FinalizeParams(remote_audio_path=str(audio)))
    assert audio.exists()


def test_pipeline_failure_marks_job_failed_and_keeps_audio(tmp_path: Path) -> None:
    env = Env(tmp_path, error=RuntimeError("quota exceeded"))
    audio = env.upload()

    job_id = env.submit(FinalizeParams(remote_audio_path=str(audio)))

    job = env.jobs.get(job_id)
    assert job is not None and job.status == "failed"
    assert job.error == "RuntimeError: quota exceeded"
    assert audio.exists()


def test_missing_audio_file_fails_with_clear_error(tmp_path: Path) -> None:
    env = Env(tmp_path)
    job_id = env.submit(FinalizeParams(remote_audio_path=str(tmp_path / "gone.webm")))
    job = env.jobs.get(job_id)
    assert job is not None and job.status == "failed" and "missing" in (job.error or "")
    assert env.pipeline.calls == 0


def test_job_requires_an_existing_session(tmp_path: Path) -> None:
    env = Env(tmp_path)
    with pytest.raises(sqlite3.IntegrityError):
        env.jobs.create("ghost", FinalizeParams())


def test_job_never_deletes_outside_audio_dir(tmp_path: Path) -> None:
    env = Env(tmp_path)
    outside = tmp_path / "precious"
    outside.mkdir()
    victim = outside / "remote.webm"
    victim.write_bytes(b"keep me")

    job_id = env.submit(FinalizeParams(remote_audio_path=str(victim)))

    assert env.jobs.get(job_id).status == "succeeded"  # type: ignore[union-attr]
    assert victim.exists()


def test_already_claimed_job_is_not_executed_twice(tmp_path: Path) -> None:
    env = Env(tmp_path)
    job_id = env.submit(FinalizeParams())
    assert env.pipeline.calls == 1

    env.runner.submit(job_id)  # job is already succeeded, so claim() fails
    assert env.pipeline.calls == 1


def test_success_replaces_session_transcript(tmp_path: Path) -> None:
    env = Env(tmp_path)
    draft = TranscriptSegment(id="draft", timestamp_sec=1, speaker="A", track="remote", text="d")
    env.sessions.add_transcript_segments(env.session_id, [draft])

    env.submit(FinalizeParams())

    assert [s.id for s in env.sessions.get_transcript(env.session_id)] == ["seg-00001"]
