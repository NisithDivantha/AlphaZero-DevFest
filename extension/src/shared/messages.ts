/**
 * Shared TypeScript domain schemas and discriminated-union runtime messages
 * across Side Panel, Service Worker, Offscreen Document, and Meet Content Script.
 */

import type { CaptionConnectionState, CaptionMessage } from './captions';

export type TrackType = 'local' | 'remote';

export type InsightLanguage = 'English' | 'Sinhala' | 'Bilingual';

export type RecordingState =
  | 'idle'
  | 'starting'
  | 'recording'
  | 'stopping'
  | 'finalizing';

export type FinalizationStage = 'stopping_audio' | 'generating_report' | null;

export interface SpeakerInterval {
  start_sec: number;
  end_sec: number;
  speakers: string[];
  is_overlap: boolean;
}

export interface TranscriptSegment {
  id: string;
  timestamp_sec: number;
  speaker: string;
  track: TrackType;
  text: string;
  is_overlap: boolean;
  overlap_speakers: string[];
  /** Set on the final transcript only. */
  end_sec?: number | null;
  confidence?: number | null;
  speaker_source?: 'local-track' | 'fused' | 'dom-only' | 'diarization-only' | null;
  speaker_label?: string | null;
  /** Frontend only: a live caption still being recognised; replaced by its final version. */
  interim?: boolean;
}

export interface ActionItem {
  task: string;
  owner: string;
  deadline: string | null;
  status: 'open' | 'done';
}

export interface AgendaItem {
  id: string;
  topic: string;
  covered: boolean;
  notes: string | null;
}

export interface FacilitatorPulse {
  executive_summary: string[];
  decisions: string[];
  open_questions: string[];
  action_items: ActionItem[];
  agenda_updates: AgendaItem[];
  language_mix: string;
}

export interface AskCitation {
  segment_id: string;
  timestamp_sec: number;
  speaker: string;
  excerpt: string;
}

export interface AskResponse {
  answer: string;
  citations: AskCitation[];
  language_detected: string;
}

export interface FinalMeetingReport {
  title: string;
  facilitator: FacilitatorPulse;
  clean_transcript: TranscriptSegment[];
  live_transcript?: TranscriptSegment[];
  follow_up_email: string;
  markdown_export: string;
  /** Non-fatal problems, e.g. an audio chunk that could not be transcribed. */
  warnings?: string[];
}

export interface SessionCreateResponse {
  session_id: string;
  title: string;
  local_speaker_name: string;
  agenda: AgendaItem[];
  keywords: string[];
  created_at: string;
}

export interface RecordingStatusSnapshot {
  state: RecordingState;
  finalizationStage?: FinalizationStage;
  sessionId: string | null;
  startedAtMs: number | null;
  micEnabled: boolean;
  activeSpeakers: string[];
  detectedSpeakers: string[];
  mutedSpeakers?: string[];
  isOverlap: boolean;
  localUserName: string | null;
  localUserMuted?: boolean;
  isOnMeetTab?: boolean;
  noiseReductionEnabled?: boolean;
  /** State of the live-caption connection, so a reopened side panel can show it. */
  captionState?: CaptionConnectionState;
}

/* =========================================================================
 * Chrome Runtime Discriminated Union Messages
 * ========================================================================= */

export type SidePanelToBackgroundMessage =
  | {
      type: 'START_RECORDING';
      sessionId: string;
      apiBaseUrl: string;
      localSpeakerName: string;
      noiseReductionEnabled?: boolean;
    }
  | {
      type: 'SET_NOISE_REDUCTION';
      enabled: boolean;
    }
  | {
      type: 'STOP_RECORDING';
      sessionId: string;
      apiBaseUrl: string;
      outputLanguage: InsightLanguage;
    }
  | {
      type: 'GET_RECORDING_STATUS';
    };

export type BackgroundToOffscreenMessage =
  | {
      type: 'OFFSCREEN_START_CAPTURE';
      streamId: string;
      mediaSource: 'tab' | 'desktop';
      sessionId: string;
      apiBaseUrl: string;
      localSpeakerName: string;
      startedAtMs: number;
      localUserMuted?: boolean;
      noiseReductionEnabled?: boolean;
    }
  | {
      type: 'OFFSCREEN_STOP_CAPTURE';
      sessionId: string;
      apiBaseUrl: string;
      outputLanguage: InsightLanguage;
    }
  | {
      type: 'OFFSCREEN_SET_LOCAL_MIC_MUTED';
      muted: boolean;
    }
  | {
      type: 'OFFSCREEN_SET_NOISE_REDUCTION';
      enabled: boolean;
    };

export type BackgroundToContentMessage =
  | {
      type: 'CONTENT_START_OBSERVING';
      sessionId: string;
      startedAtMs: number;
    }
  | {
      type: 'CONTENT_STOP_OBSERVING';
    }
  | {
      type: 'CONTENT_REQUEST_SPEAKER_SNAPSHOT';
    };

export type ContentToBackgroundMessage =
  | {
      type: 'SPEAKER_EVENTS_BATCH';
      sessionId: string;
      intervals: SpeakerInterval[];
      localUserName?: string;
      participants?: string[];
    }
  | {
      type: 'ACTIVE_SPEAKERS_LIVE';
      speakers: string[];
      isOverlap: boolean;
      localUserName?: string;
      localUserMuted?: boolean;
      participants?: string[];
      mutedSpeakers?: string[];
    };

export type OffscreenToBackgroundMessage =
  | {
      type: 'OFFSCREEN_CAPTURE_READY';
      sessionId: string;
      micEnabled: boolean;
      warning?: string;
    }
  | {
      type: 'CAPTION_UPDATE';
      sessionId: string;
      caption: CaptionMessage;
    }
  | {
      type: 'CAPTION_STATUS';
      sessionId: string;
      state: CaptionConnectionState;
    }
  | {
      type: 'FINALIZATION_PROGRESS';
      sessionId: string;
      stage: Exclude<FinalizationStage, null>;
      /** Optional human-readable progress, e.g. "Transcribing audio (2 of 3)". */
      detail?: string;
    }
  | {
      type: 'FINALIZATION_COMPLETE';
      sessionId: string;
      report: FinalMeetingReport;
    }
  | {
      type: 'EXTENSION_ERROR';
      code: string;
      message: string;
      recoverable?: boolean;
    }
  | {
      type: 'EXTENSION_WARNING';
      code: string;
      message: string;
    }
  | {
      type: 'MIC_PERMISSION_GRANTED';
    }
  | {
      type: 'MEET_TAB_STATUS';
      isOnMeetTab: boolean;
    };

export type BackgroundToSidePanelMessage =
  | {
      type: 'RECORDING_STATE_CHANGED';
      state: RecordingState;
      finalizationStage?: FinalizationStage;
      sessionId: string | null;
      startedAtMs: number | null;
      micEnabled: boolean;
      warning?: string;
    }
  | {
      type: 'CAPTION_UPDATE';
      sessionId: string;
      caption: CaptionMessage;
    }
  | {
      type: 'CAPTION_STATUS';
      sessionId: string;
      state: CaptionConnectionState;
    }
  | {
      type: 'ACTIVE_SPEAKERS_LIVE';
      speakers: string[];
      isOverlap: boolean;
      localUserName?: string;
      localUserMuted?: boolean;
      participants?: string[];
      mutedSpeakers?: string[];
    }
  | {
      type: 'FINALIZATION_PROGRESS';
      sessionId: string;
      stage: Exclude<FinalizationStage, null>;
      /** Optional human-readable progress, e.g. "Transcribing audio (2 of 3)". */
      detail?: string;
    }
  | {
      type: 'FINALIZATION_COMPLETE';
      sessionId: string;
      report: FinalMeetingReport;
    }
  | {
      type: 'EXTENSION_ERROR';
      code: string;
      message: string;
      recoverable?: boolean;
    }
  | {
      type: 'EXTENSION_WARNING';
      code: string;
      message: string;
    }
  | {
      type: 'MIC_PERMISSION_GRANTED';
    }
  | {
      type: 'MEET_TAB_STATUS';
      isOnMeetTab: boolean;
    };

export type ExtensionMessage =
  | SidePanelToBackgroundMessage
  | BackgroundToOffscreenMessage
  | BackgroundToContentMessage
  | ContentToBackgroundMessage
  | OffscreenToBackgroundMessage
  | BackgroundToSidePanelMessage;

export interface StartRecordingResponse {
  ok: boolean;
  error?: string;
  code?: string;
  micEnabled?: boolean;
  startedAtMs?: number;
  warning?: string;
}

export interface StopRecordingResponse {
  ok: boolean;
  error?: string;
}
