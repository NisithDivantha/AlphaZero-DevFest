"""Persistent background-job records for post-meeting finalization.

State machine: ``queued -> running -> succeeded | failed`` and ``failed -> queued`` (retry).
Transitions are enforced in SQL so concurrent callers cannot start a job twice.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import uuid4

from pydantic import BaseModel

from app.models.schemas import FinalMeetingReport, InsightLanguage, JobResponse, JobStatus
from app.services.database import Database

INTERRUPTED_MESSAGE = "Interrupted by a server restart. Retry to resume from the saved audio."


class FinalizeParams(BaseModel):
    """Everything a finalize job needs besides the session itself."""

    remote_audio_path: str | None = None
    local_audio_path: str | None = None
    remote_audio_offset_sec: float = 0.0
    local_audio_offset_sec: float = 0.0
    output_language: InsightLanguage = "Bilingual"
    title: str | None = None


@dataclass(frozen=True, slots=True)
class JobRecord:
    job_id: str
    session_id: str
    status: JobStatus
    stage: str
    progress_current: int
    progress_total: int
    error: str | None
    params: FinalizeParams
    result: FinalMeetingReport | None
    created_at: str
    updated_at: str

    def to_response(self) -> JobResponse:
        return JobResponse(
            job_id=self.job_id,
            session_id=self.session_id,
            status=self.status,
            stage=self.stage,
            progress_current=self.progress_current,
            progress_total=self.progress_total,
            error=self.error,
            report=self.result,
            created_at=self.created_at,
            updated_at=self.updated_at,
        )


def _now() -> str:
    return datetime.now(UTC).isoformat()


class JobStore:
    """CRUD and state transitions for finalize jobs."""

    def __init__(self, db: Database) -> None:
        self._db = db

    def create(self, session_id: str, params: FinalizeParams) -> JobRecord:
        job_id = uuid4().hex[:12]
        now = _now()
        with self._db.transaction() as conn:
            conn.execute(
                "INSERT INTO jobs (job_id, session_id, status, stage, params_json,"
                " created_at, updated_at) VALUES (?, ?, 'queued', 'queued', ?, ?, ?)",
                (job_id, session_id, params.model_dump_json(), now, now),
            )
        record = self.get(job_id)
        assert record is not None
        return record

    def get(self, job_id: str) -> JobRecord | None:
        with self._db.connect() as conn:
            row = conn.execute("SELECT * FROM jobs WHERE job_id = ?", (job_id,)).fetchone()
        if row is None:
            return None
        result_raw = row["result_json"]
        return JobRecord(
            job_id=row["job_id"],
            session_id=row["session_id"],
            status=row["status"],
            stage=row["stage"],
            progress_current=row["progress_current"],
            progress_total=row["progress_total"],
            error=row["error"],
            params=FinalizeParams.model_validate_json(row["params_json"]),
            result=FinalMeetingReport.model_validate_json(result_raw) if result_raw else None,
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    def claim(self, job_id: str) -> bool:
        """Move queued -> running. Returns False if the job is not queued (already taken)."""
        with self._db.transaction() as conn:
            cursor = conn.execute(
                "UPDATE jobs SET status = 'running', stage = 'starting', error = NULL,"
                " updated_at = ? WHERE job_id = ? AND status = 'queued'",
                (_now(), job_id),
            )
            return cursor.rowcount == 1

    def update_progress(self, job_id: str, stage: str, current: int = 0, total: int = 0) -> None:
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE jobs SET stage = ?, progress_current = ?, progress_total = ?,"
                " updated_at = ? WHERE job_id = ? AND status = 'running'",
                (stage, current, total, _now(), job_id),
            )

    def succeed(self, job_id: str, report: FinalMeetingReport) -> None:
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE jobs SET status = 'succeeded', stage = 'done', error = NULL,"
                " result_json = ?, updated_at = ? WHERE job_id = ?",
                (report.model_dump_json(), _now(), job_id),
            )

    def fail(self, job_id: str, error: str) -> None:
        with self._db.transaction() as conn:
            conn.execute(
                "UPDATE jobs SET status = 'failed', error = ?, updated_at = ? WHERE job_id = ?",
                (error[:1000], _now(), job_id),
            )

    def requeue(self, job_id: str) -> bool:
        """Move failed -> queued for a retry. Returns False if the job is not failed."""
        with self._db.transaction() as conn:
            cursor = conn.execute(
                "UPDATE jobs SET status = 'queued', stage = 'queued', progress_current = 0,"
                " progress_total = 0, error = NULL, updated_at = ?"
                " WHERE job_id = ? AND status = 'failed'",
                (_now(), job_id),
            )
            return cursor.rowcount == 1

    def mark_interrupted(self) -> int:
        """Fail jobs left queued/running by a previous process. Returns how many."""
        with self._db.transaction() as conn:
            cursor = conn.execute(
                "UPDATE jobs SET status = 'failed', error = ?, updated_at = ?"
                " WHERE status IN ('queued', 'running')",
                (INTERRUPTED_MESSAGE, _now()),
            )
            return cursor.rowcount
