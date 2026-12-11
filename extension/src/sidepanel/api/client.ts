/**
 * Typed HTTP client for the Bilingual Google Meet AI Facilitator FastAPI backend.
 */

import type {
  AskResponse,
  FacilitatorPulse,
  FinalMeetingReport,
  InsightLanguage,
  SessionCreateResponse,
} from '../../shared/messages';
import { pollFinalizeJob, submitFinalizeJob } from '../../shared/finalizeJob';

export const DEFAULT_API_BASE_URL = 'http://localhost:8000';

export class ApiError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let detail = response.statusText;
    try {
      const errBody = (await response.json()) as { detail?: string };
      if (errBody?.detail) {
        detail = errBody.detail;
      }
    } catch {
      const text = await response.text().catch(() => '');
      if (text) detail = text;
    }
    throw new ApiError(response.status, detail);
  }
  return (await response.json()) as T;
}

export async function checkBackendHealth(baseUrl = DEFAULT_API_BASE_URL): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 3000);
    const response = await fetch(`${baseUrl}/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    window.clearTimeout(timeout);
    return response.ok;
  } catch {
    return false;
  }
}

export async function createSession(
  params: {
    title: string;
    agenda: string[];
    keywords: string[];
    localSpeakerName: string;
  },
  baseUrl = DEFAULT_API_BASE_URL,
): Promise<SessionCreateResponse> {
  const response = await fetch(`${baseUrl}/api/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: params.title || 'Google Meet Session',
      agenda: params.agenda,
      keywords: params.keywords,
      local_speaker_name: params.localSpeakerName || 'You',
    }),
  });
  return parseJsonOrThrow<SessionCreateResponse>(response);
}

export async function updateSessionSetup(
  sessionId: string,
  params: {
    title?: string;
    agenda?: string[];
    keywords?: string[];
    localSpeakerName?: string;
  },
  baseUrl = DEFAULT_API_BASE_URL,
): Promise<SessionCreateResponse> {
  const response = await fetch(`${baseUrl}/api/sessions/${sessionId}/setup`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: params.title,
      agenda: params.agenda,
      keywords: params.keywords,
      local_speaker_name: params.localSpeakerName,
    }),
  });
  return parseJsonOrThrow<SessionCreateResponse>(response);
}

export async function requestFacilitatorPulse(
  sessionId: string,
  outputLanguage: InsightLanguage,
  baseUrl = DEFAULT_API_BASE_URL,
): Promise<FacilitatorPulse> {
  const response = await fetch(`${baseUrl}/api/sessions/${sessionId}/pulse`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ output_language: outputLanguage }),
  });
  return parseJsonOrThrow<FacilitatorPulse>(response);
}

export async function askMeetingQuestion(
  sessionId: string,
  question: string,
  outputLanguage: InsightLanguage,
  baseUrl = DEFAULT_API_BASE_URL,
): Promise<AskResponse> {
  const response = await fetch(`${baseUrl}/api/sessions/${sessionId}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question,
      output_language: outputLanguage,
    }),
  });
  return parseJsonOrThrow<AskResponse>(response);
}

export async function finalizeWithDemoAudio(
  sessionId: string,
  file: File,
  outputLanguage: InsightLanguage,
  title?: string,
  baseUrl = DEFAULT_API_BASE_URL,
): Promise<FinalMeetingReport> {
  const formData = new FormData();
  // The demo file stands in for the remote (meeting) track.
  formData.append('remote_audio', file, file.name);
  formData.append('output_language', outputLanguage);
  if (title?.trim()) {
    formData.append('title', title.trim());
  }

  const job = await submitFinalizeJob(baseUrl, sessionId, formData);
  return pollFinalizeJob(baseUrl, job.job_id);
}
