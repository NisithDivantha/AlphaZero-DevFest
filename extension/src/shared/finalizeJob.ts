import type { FinalMeetingReport } from './messages';

export type FinalizeJobStatus = 'queued' | 'running' | 'succeeded' | 'failed';

/** Mirrors the backend `JobResponse`. */
export interface FinalizeJob {
  job_id: string;
  session_id: string;
  status: FinalizeJobStatus;
  stage: string;
  progress_current: number;
  progress_total: number;
  error: string | null;
  report: FinalMeetingReport | null;
  created_at: string;
  updated_at: string;
}

/** The backend finished the job unsuccessfully. Its audio is kept, so retrying is possible. */
export class FinalizeJobError extends Error {
  constructor(
    message: string,
    readonly jobId: string,
  ) {
    super(message);
    this.name = 'FinalizeJobError';
  }
}

const DEFAULT_POLL_INTERVAL_MS = 2000;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;

const STAGE_LABELS: Record<string, string> = {
  queued: 'Waiting to start',
  starting: 'Starting',
  preparing_audio: 'Preparing audio',
  transcribing: 'Transcribing audio',
  consolidating: 'Polishing transcript',
  writing_report: 'Writing summary and email',
};

/** Human-readable progress, e.g. "Transcribing audio (2 of 3)". */
export function describeJobProgress(job: FinalizeJob): string {
  const label = STAGE_LABELS[job.stage] ?? 'Processing';
  if (job.progress_total > 0) {
    const shown = Math.min(job.progress_total, job.progress_current + (job.stage === 'consolidating' ? 1 : 0));
    return `${label} (${shown} of ${job.progress_total})`;
  }
  return label;
}

async function readError(response: Response): Promise<string> {
  const detail = await response.text().catch(() => response.statusText);
  return `(${response.status}) ${detail.slice(0, 180)}`;
}

/** Upload recordings and start the backend finalize job. */
export async function submitFinalizeJob(
  baseUrl: string,
  sessionId: string,
  body: FormData,
): Promise<FinalizeJob> {
  const response = await fetch(`${baseUrl}/api/sessions/${sessionId}/finalize`, {
    method: 'POST',
    body,
  });
  if (!response.ok) {
    throw new Error(`Could not start finalization ${await readError(response)}`);
  }
  return (await response.json()) as FinalizeJob;
}

export interface PollOptions {
  onProgress?: (job: FinalizeJob) => void;
  intervalMs?: number;
  signal?: AbortSignal;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      },
      { once: true },
    );
  });
}

/**
 * Poll a finalize job until it finishes and return its report.
 * Tolerates brief network failures; throws `FinalizeJobError` if the job fails.
 */
export async function pollFinalizeJob(
  baseUrl: string,
  jobId: string,
  { onProgress, intervalMs = DEFAULT_POLL_INTERVAL_MS, signal }: PollOptions = {},
): Promise<FinalMeetingReport> {
  let consecutiveErrors = 0;
  for (;;) {
    let job: FinalizeJob;
    try {
      const response = await fetch(`${baseUrl}/api/jobs/${jobId}`, { signal });
      if (!response.ok) {
        throw new Error(`Job status request failed ${await readError(response)}`);
      }
      job = (await response.json()) as FinalizeJob;
      consecutiveErrors = 0;
    } catch (error) {
      if (signal?.aborted) throw error;
      consecutiveErrors += 1;
      if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) throw error;
      await delay(intervalMs, signal);
      continue;
    }

    if (job.status === 'succeeded') {
      if (!job.report) throw new FinalizeJobError('Finalization finished without a report.', jobId);
      return job.report;
    }
    if (job.status === 'failed') {
      throw new FinalizeJobError(job.error ?? 'Finalization failed.', jobId);
    }
    onProgress?.(job);
    await delay(intervalMs, signal);
  }
}
