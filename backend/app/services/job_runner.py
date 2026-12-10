"""Executes finalize jobs in the background and applies the audio-retention policy."""

from __future__ import annotations

import logging
import shutil
from concurrent.futures import Executor
from pathlib import Path
from typing import Protocol

from app.config import Settings
from app.models.schemas import (
    AgendaItem,
    FinalMeetingReport,
    InsightLanguage,
    TranscriptSegment,
)
from app.services.finalization import TrackRecording, TranscriptPipeline
from app.services.jobs import JobRecord, JobStore
from app.services.session_store import SessionStore

logger = logging.getLogger(__name__)


class ReportGenerator(Protocol):
    """Builds the facilitator summary and follow-up email for a final transcript."""

    def generate_final_report(
        self,
        *,
        title: str,
        transcript: list[TranscriptSegment],
        agenda: list[AgendaItem],
        keywords: list[str],
        output_language: InsightLanguage = "Bilingual",
        warnings: list[str] | None = None,
    ) -> FinalMeetingReport: ...


class FinalizeJobRunner:
    """Runs queued finalize jobs on an executor. ``submit`` never blocks on the work."""

    def __init__(
        self,
        *,
        jobs: JobStore,
        sessions: SessionStore,
        pipeline: TranscriptPipeline,
        reports: ReportGenerator,
        settings: Settings,
        executor: Executor,
    ) -> None:
        self._jobs = jobs
        self._sessions = sessions
        self._pipeline = pipeline
        self._reports = reports
        self._settings = settings
        self._executor = executor

    def submit(self, job_id: str) -> None:
        self._executor.submit(self._run, job_id)

    def _discard_audio(self, job: JobRecord) -> None:
        """Delete the upload directories of a job, but only inside the audio directory."""
        root = self._settings.audio_dir.resolve()
        params = job.params
        for raw in (params.remote_audio_path, params.local_audio_path):
            if raw is None:
                continue
            upload_dir = Path(raw).resolve().parent
            if upload_dir != root and upload_dir.is_relative_to(root):
                shutil.rmtree(upload_dir, ignore_errors=True)

    def _run(self, job_id: str) -> None:
        """Execute one job. Never raises: every failure is recorded on the job."""
        if not self._jobs.claim(job_id):
            logger.info("Job %s is not queued; skipping", job_id)
            return
        job = self._jobs.get(job_id)
        if job is None:
            return

        workdir = self._settings.work_dir / job_id
        succeeded = False
        try:
            report = self._execute(job, workdir)
            self._jobs.succeed(job_id, report)
            succeeded = True
        except Exception as exc:
            logger.exception("Finalize job %s failed", job_id)
            self._jobs.fail(job_id, f"{type(exc).__name__}: {exc}")
        finally:
            shutil.rmtree(workdir, ignore_errors=True)
            if succeeded and not self._settings.keep_audio_on_success:
                self._discard_audio(job)

    def _execute(self, job: JobRecord, workdir: Path) -> FinalMeetingReport:
        session = self._sessions.get_session(job.session_id)
        if session is None:
            raise LookupError(f"Session '{job.session_id}' no longer exists")

        params = job.params
        remote = self._recording(params.remote_audio_path, params.remote_audio_offset_sec)
        local = self._recording(params.local_audio_path, params.local_audio_offset_sec)
        title = (params.title or "").strip() or session.title

        draft_transcript = self._sessions.get_transcript(session.session_id)
        result = self._pipeline.run(
            remote=remote,
            local=local,
            local_speaker_name=session.local_speaker_name,
            intervals=self._sessions.get_speaker_intervals(session.session_id),
            vocabulary=[*session.keywords, *session.participants, session.local_speaker_name],
            title=title,
            workdir=workdir,
            draft_transcript=draft_transcript,
            on_progress=lambda stage, cur, tot: self._jobs.update_progress(
                job.job_id, stage, cur, tot
            ),
        )

        # Preserve the original live transcript (or pre-cleanup raw transcript for uploads)
        # alongside the cleaned version so the UI can let users compare both.
        preserved_live = list(draft_transcript) if draft_transcript else list(result.raw_segments)

        self._jobs.update_progress(job.job_id, "writing_report")
        report = self._reports.generate_final_report(
            title=title,
            transcript=result.segments,
            agenda=session.agenda,
            keywords=session.keywords,
            output_language=params.output_language,
            warnings=result.warnings,
        )
        if preserved_live and not report.live_transcript:
            report = report.model_copy(update={"live_transcript": preserved_live})
        logger.info(
            "Finalized %s: %d segments, %d edited, %d rejected, %d warnings",
            job.session_id, len(result.segments), result.edited, result.rejected,
            len(result.warnings),
        )
        if report.clean_transcript:
            self._sessions.replace_transcript(session.session_id, report.clean_transcript)
        self._sessions.update_pulse(session.session_id, report.facilitator)
        return report

    @staticmethod
    def _recording(path: str | None, offset_sec: float) -> TrackRecording | None:
        if path is None:
            return None
        file = Path(path)
        if not file.is_file():
            raise FileNotFoundError(f"Saved audio is missing: {file.name}")
        return TrackRecording(file, offset_sec)
