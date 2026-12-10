import { useCallback, useEffect, useReducer, useRef } from 'react';
import type {
  AgendaItem,
  BackgroundToSidePanelMessage,
  FacilitatorPulse,
  FinalizationStage,
  FinalMeetingReport,
  InsightLanguage,
  RecordingState,
  RecordingStatusSnapshot,
  StartRecordingResponse,
  StopRecordingResponse,
  TranscriptSegment,
} from '../../shared/messages';
import {
  DEFAULT_API_BASE_URL,
  askMeetingQuestion,
  createSession,
  finalizeWithDemoAudio,
  updateSessionSetup,
} from '../api/client';
import type { ChatMessage } from '../components/AskMeetingTab';
import {
  mergeTranscriptSegments,
  mergeUniqueSpeakers,
  parseKeywords,
} from '../utils/speakerUtils';
import type { ShowSnackbarFn } from './useSnackbar';
import { captionToSegment, type CaptionConnectionState, type CaptionMessage } from '../../shared/captions';

export interface MeetingSessionState {
  recordingState: RecordingState;
  finalizationStage: FinalizationStage;
  /** Live progress text while the backend finalizes, e.g. "Transcribing audio (2 of 3)". */
  finalizationDetail: string | null;
  sessionId: string | null;
  startedAtMs: number | null;
  isUploadingDemo: boolean;

  meetingTitle: string;
  agendaTopics: string[];
  keywordsInput: string;
  localSpeakerName: string;

  activeSpeakers: string[];
  detectedSpeakers: string[];
  mutedSpeakers: string[];
  isLiveOverlap: boolean;
  isOnMeetTab: boolean;
  localUserMuted: boolean;

  /** State of the live-caption connection. */
  captionState: CaptionConnectionState;

  segments: TranscriptSegment[];
  liveSegments: TranscriptSegment[];
  finalizedCaptionRevision: number;
  pulse: FacilitatorPulse | null;
  agendaItems: AgendaItem[];
  finalReport: FinalMeetingReport | null;
  lastPulseAtMs: number | null;

  chatMessages: ChatMessage[];
  isAsking: boolean;
}

const INITIAL_SESSION_STATE: MeetingSessionState = {
  recordingState: 'idle',
  finalizationStage: null,
  finalizationDetail: null,
  sessionId: null,
  startedAtMs: null,
  isUploadingDemo: false,

  meetingTitle: 'Google Meet Session',
  agendaTopics: [],
  keywordsInput: '',
  localSpeakerName: 'You',

  activeSpeakers: [],
  detectedSpeakers: [],
  mutedSpeakers: [],
  isLiveOverlap: false,
  isOnMeetTab: false,
  localUserMuted: false,

  captionState: 'idle',

  segments: [],
  liveSegments: [],
  finalizedCaptionRevision: 0,
  pulse: null,
  agendaItems: [],
  finalReport: null,
  lastPulseAtMs: null,

  chatMessages: [],
  isAsking: false,
};

type SessionAction =
  | { type: 'HYDRATE_STATUS'; status: RecordingStatusSnapshot }
  | {
      type: 'RECORDING_STATE_CHANGED';
      state: RecordingState;
      finalizationStage?: FinalizationStage;
      sessionId: string | null;
      startedAtMs: number | null;
    }
  | { type: 'FINALIZATION_PROGRESS'; stage: Exclude<FinalizationStage, null>; detail?: string }
  | { type: 'CAPTION_RECEIVED'; caption: CaptionMessage }
  | { type: 'CAPTION_STATE'; state: CaptionConnectionState }
  | {
      type: 'SPEAKERS_LIVE';
      speakers: string[];
      isOverlap: boolean;
      localUserName?: string;
      localUserMuted?: boolean;
      participants?: string[];
      mutedSpeakers?: string[];
    }
  | { type: 'MEET_TAB_STATUS'; isOnMeetTab: boolean }
  | { type: 'FINALIZATION_COMPLETE'; report: FinalMeetingReport; timestampMs: number }
  | { type: 'FATAL_ERROR' }
  | { type: 'SET_STOPPING' }
  | { type: 'SET_UPLOADING_DEMO'; uploading: boolean }
  | { type: 'RESET_FOR_NEW_SESSION'; sessionId: string; agenda: AgendaItem[] }
  | { type: 'SET_MEETING_TITLE'; title: string }
  | { type: 'SET_KEYWORDS_INPUT'; keywordsInput: string }
  | { type: 'ADD_AGENDA_TOPIC'; topic: string; id: string }
  | { type: 'REMOVE_AGENDA_TOPIC'; index: number }
  | { type: 'SET_AGENDA_ITEMS'; items: AgendaItem[] }
  | { type: 'TOGGLE_AGENDA_COVERED'; id: string }
  | { type: 'APPLY_PULSE'; pulse: FacilitatorPulse; timestampMs: number }
  | { type: 'ADD_CHAT_MESSAGE'; message: ChatMessage }
  | { type: 'SET_ASKING'; isAsking: boolean };

function sessionReducer(
  state: MeetingSessionState,
  action: SessionAction,
): MeetingSessionState {
  switch (action.type) {
    case 'HYDRATE_STATUS': {
      const s = action.status;
      return {
        ...state,
        recordingState: s.state,
        finalizationStage: s.finalizationStage ?? null,
        sessionId: s.sessionId ?? state.sessionId,
        startedAtMs: s.startedAtMs ?? state.startedAtMs,
        activeSpeakers: s.activeSpeakers ?? [],
        detectedSpeakers: s.detectedSpeakers ?? [],
        mutedSpeakers: s.mutedSpeakers ?? [],
        isLiveOverlap: Boolean(s.isOverlap),
        isOnMeetTab: Boolean(s.isOnMeetTab),
        localUserMuted: Boolean(s.localUserMuted),
        captionState: s.captionState ?? 'idle',
        localSpeakerName: s.localUserName ?? state.localSpeakerName,
      };
    }

    case 'RECORDING_STATE_CHANGED': {
      const nextStage =
        action.finalizationStage !== undefined
          ? action.finalizationStage
          : action.state === 'idle' || action.state === 'recording'
            ? null
            : state.finalizationStage;
      const clearActive =
        action.state === 'idle' || action.state === 'stopping' || action.state === 'finalizing';
      return {
        ...state,
        recordingState: action.state,
        finalizationStage: nextStage,
        sessionId: action.sessionId ?? state.sessionId,
        startedAtMs: action.startedAtMs,
        activeSpeakers: clearActive ? [] : state.activeSpeakers,
        isLiveOverlap: clearActive ? false : state.isLiveOverlap,
      };
    }

    case 'FINALIZATION_PROGRESS':
      return {
        ...state,
        finalizationStage: action.stage,
        finalizationDetail: action.detail ?? null,
        recordingState: action.stage === 'generating_report' ? 'finalizing' : 'stopping',
        activeSpeakers: [],
        isLiveOverlap: false,
      };

    case 'CAPTION_RECEIVED': {
      // The segment id is the utterance id, so a later update (an updated interim or the
      // final) replaces the earlier one in place. If screen sharing hides the remote tile
      // highlight in a 1-on-1 call, attribute the unlabelled remote caption to the sole remote participant.
      const localKey = state.localSpeakerName.trim().toLowerCase();
      const knownRemotes = state.detectedSpeakers.filter((name) => {
        const key = name.trim().toLowerCase();
        return (
          key !== localKey &&
          key !== 'you' &&
          !/^(remote|unknown|speaker\s+\d+)$/i.test(key)
        );
      });
      const remoteFallback = knownRemotes.length === 1 ? knownRemotes[0] : 'Unknown';
      return {
        ...state,
        finalizedCaptionRevision:
          state.finalizedCaptionRevision + (action.caption.final ? 1 : 0),
        segments: mergeTranscriptSegments(state.segments, [
          captionToSegment(action.caption, state.localSpeakerName, remoteFallback),
        ]),
      };
    }

    case 'CAPTION_STATE':
      return { ...state, captionState: action.state };

    case 'SPEAKERS_LIVE': {
      const incoming = mergeUniqueSpeakers(
        action.participants,
        action.speakers,
        action.localUserName ? [action.localUserName] : [],
      );
      return {
        ...state,
        activeSpeakers: action.speakers,
        isLiveOverlap: action.isOverlap,
        localUserMuted:
          action.localUserMuted !== undefined ? action.localUserMuted : state.localUserMuted,
        mutedSpeakers:
          action.mutedSpeakers !== undefined ? action.mutedSpeakers : state.mutedSpeakers,
        detectedSpeakers:
          state.recordingState === 'recording'
            ? mergeUniqueSpeakers(state.detectedSpeakers, incoming)
            : incoming,
        localSpeakerName: action.localUserName ?? state.localSpeakerName,
      };
    }

    case 'MEET_TAB_STATUS':
      return state.isOnMeetTab === action.isOnMeetTab
        ? state
        : { ...state, isOnMeetTab: action.isOnMeetTab };

    case 'FINALIZATION_COMPLETE': {
      const preservedLive =
        action.report.live_transcript && action.report.live_transcript.length > 0
          ? action.report.live_transcript
          : state.segments;
      return {
        ...state,
        finalReport: action.report,
        pulse: action.report.facilitator,
        lastPulseAtMs: action.timestampMs,
        segments:
          action.report.clean_transcript.length > 0
            ? action.report.clean_transcript
            : state.segments,
        liveSegments: preservedLive,
        agendaItems:
          action.report.facilitator.agenda_updates.length > 0
            ? action.report.facilitator.agenda_updates
            : state.agendaItems,
        finalizationStage: null,
        recordingState: 'idle',
        activeSpeakers: [],
        isLiveOverlap: false,
      };
    }

    case 'FATAL_ERROR':
      return {
        ...state,
        finalizationStage: null,
        recordingState: 'idle',
      };

    case 'SET_STOPPING':
      return {
        ...state,
        recordingState: 'stopping',
        finalizationStage: 'stopping_audio',
        activeSpeakers: [],
        isLiveOverlap: false,
      };

    case 'SET_UPLOADING_DEMO':
      return { ...state, isUploadingDemo: action.uploading };

    case 'RESET_FOR_NEW_SESSION':
      return {
        ...state,
        sessionId: action.sessionId,
        agendaItems: action.agenda,
        segments: [],
        liveSegments: [],
        finalizedCaptionRevision: 0,
        detectedSpeakers: [],
        captionState: 'idle',
        pulse: null,
        finalReport: null,
        lastPulseAtMs: null,
        finalizationStage: null,
        chatMessages: [],
      };

    case 'SET_MEETING_TITLE':
      return { ...state, meetingTitle: action.title };

    case 'SET_KEYWORDS_INPUT':
      return { ...state, keywordsInput: action.keywordsInput };

    case 'ADD_AGENDA_TOPIC':
      return {
        ...state,
        agendaTopics: [...state.agendaTopics, action.topic],
        agendaItems: [
          ...state.agendaItems,
          { id: action.id, topic: action.topic, covered: false, notes: null },
        ],
      };

    case 'REMOVE_AGENDA_TOPIC': {
      const removed = state.agendaTopics[action.index];
      return {
        ...state,
        agendaTopics: state.agendaTopics.filter((_, idx) => idx !== action.index),
        agendaItems: state.agendaItems.filter((item) => item.topic !== removed),
      };
    }

    case 'SET_AGENDA_ITEMS':
      return { ...state, agendaItems: action.items };

    case 'TOGGLE_AGENDA_COVERED':
      return {
        ...state,
        agendaItems: state.agendaItems.map((item) =>
          item.id === action.id ? { ...item, covered: !item.covered } : item,
        ),
        pulse: state.pulse
          ? {
              ...state.pulse,
              agenda_updates: state.pulse.agenda_updates.map((item) =>
                item.id === action.id ? { ...item, covered: !item.covered } : item,
              ),
            }
          : null,
      };

    case 'APPLY_PULSE':
      return {
        ...state,
        pulse: action.pulse,
        lastPulseAtMs: action.timestampMs,
        agendaItems:
          action.pulse.agenda_updates.length > 0 ? action.pulse.agenda_updates : state.agendaItems,
      };

    case 'ADD_CHAT_MESSAGE':
      return {
        ...state,
        chatMessages: [...state.chatMessages, action.message],
      };

    case 'SET_ASKING':
      return { ...state, isAsking: action.isAsking };

    default:
      return state;
  }
}

interface UseMeetingSessionParams {
  insightLanguage: InsightLanguage;
  noiseReductionEnabled: boolean;
  ensureMicPermission: () => Promise<boolean>;
  markMicGranted: () => void;
  checkBackendHealth: () => Promise<boolean>;
  showSnackbar: ShowSnackbarFn;
  onSessionStarted: () => void;
  onSessionFinalized: () => void;
  onResetSessionTracking: () => void;
}

export function useMeetingSession({
  insightLanguage,
  noiseReductionEnabled,
  ensureMicPermission,
  markMicGranted,
  checkBackendHealth,
  showSnackbar,
  onSessionStarted,
  onSessionFinalized,
  onResetSessionTracking,
}: UseMeetingSessionParams) {
  const [state, dispatch] = useReducer(sessionReducer, INITIAL_SESSION_STATE);

  const stateRef = useRef(state);
  stateRef.current = state;
  const insightLanguageRef = useRef(insightLanguage);
  insightLanguageRef.current = insightLanguage;
  const noiseReductionRef = useRef(noiseReductionEnabled);
  noiseReductionRef.current = noiseReductionEnabled;

  // Hydrate live recording status from service worker when panel opens
  useEffect(() => {
    void (async () => {
      try {
        const status = (await chrome.runtime.sendMessage({
          type: 'GET_RECORDING_STATUS',
        })) as RecordingStatusSnapshot | undefined;
        if (status) {
          dispatch({ type: 'HYDRATE_STATUS', status });
        }
      } catch {
        // Service worker may not be awake yet
      }
    })();
  }, []);

  // Listen for relayed messages from service worker
  useEffect(() => {
    const listener = (
      message: BackgroundToSidePanelMessage,
      sender: chrome.runtime.MessageSender,
    ) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;
      // Ignore direct extension/tab broadcasts from offscreen, permissions, or Meet content scripts;
      // the service worker processes and relays each event once to the Side Panel.
      if (
        sender.tab ||
        sender.url?.includes('/offscreen/') ||
        sender.url?.includes('/permissions/')
      ) {
        return;
      }

      switch (message.type) {
        case 'RECORDING_STATE_CHANGED':
          dispatch({
            type: 'RECORDING_STATE_CHANGED',
            state: message.state,
            finalizationStage: message.finalizationStage,
            sessionId: message.sessionId,
            startedAtMs: message.startedAtMs,
          });
          if (message.warning) showSnackbar(message.warning);
          break;

        case 'FINALIZATION_PROGRESS':
          dispatch({
            type: 'FINALIZATION_PROGRESS',
            stage: message.stage,
            detail: message.detail,
          });
          break;

        case 'CAPTION_UPDATE':
          dispatch({ type: 'CAPTION_RECEIVED', caption: message.caption });
          break;

        case 'CAPTION_STATUS':
          dispatch({ type: 'CAPTION_STATE', state: message.state });
          break;

        case 'ACTIVE_SPEAKERS_LIVE':
          dispatch({
            type: 'SPEAKERS_LIVE',
            speakers: message.speakers,
            isOverlap: message.isOverlap,
            localUserName: message.localUserName,
            localUserMuted: message.localUserMuted,
            participants: message.participants,
            mutedSpeakers: message.mutedSpeakers,
          });
          break;

        case 'MEET_TAB_STATUS':
          dispatch({ type: 'MEET_TAB_STATUS', isOnMeetTab: message.isOnMeetTab });
          break;

        case 'FINALIZATION_COMPLETE':
          dispatch({
            type: 'FINALIZATION_COMPLETE',
            report: message.report,
            timestampMs: Date.now(),
          });
          onSessionFinalized();
          showSnackbar('Meeting finalized! Clean transcript, summary, and email are ready.');
          break;

        case 'EXTENSION_WARNING':
          showSnackbar(message.message);
          break;

        case 'MIC_PERMISSION_GRANTED':
          markMicGranted();
          showSnackbar('Microphone enabled! Your voice will be captured on its own local track.');
          break;

        case 'EXTENSION_ERROR':
          showSnackbar(message.message, 'error');
          if (!message.recoverable) {
            dispatch({ type: 'FATAL_ERROR' });
          }
          break;
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [markMicGranted, onSessionFinalized, showSnackbar]);

  const syncSetupIfActive = useCallback(
    (nextTitle: string, nextAgenda: string[], nextKeywords: string[]) => {
      const current = stateRef.current;
      if (!current.sessionId) return;
      void updateSessionSetup(
        current.sessionId,
        {
          title: nextTitle,
          agenda: nextAgenda,
          keywords: nextKeywords,
          localSpeakerName: current.localSpeakerName,
        },
        DEFAULT_API_BASE_URL,
      )
        .then((res) => dispatch({ type: 'SET_AGENDA_ITEMS', items: res.agenda }))
        .catch(() => {});
    },
    [],
  );

  const setMeetingTitle = useCallback(
    (nextTitle: string) => {
      dispatch({ type: 'SET_MEETING_TITLE', title: nextTitle });
      const current = stateRef.current;
      syncSetupIfActive(nextTitle, current.agendaTopics, parseKeywords(current.keywordsInput));
    },
    [syncSetupIfActive],
  );

  const setKeywordsInput = useCallback(
    (nextKeywords: string) => {
      dispatch({ type: 'SET_KEYWORDS_INPUT', keywordsInput: nextKeywords });
      const current = stateRef.current;
      syncSetupIfActive(current.meetingTitle, current.agendaTopics, parseKeywords(nextKeywords));
    },
    [syncSetupIfActive],
  );

  const addAgendaTopic = useCallback(
    (topic: string) => {
      const current = stateRef.current;
      const nextAgenda = [...current.agendaTopics, topic];
      dispatch({ type: 'ADD_AGENDA_TOPIC', topic, id: `local-ag-${Date.now()}` });
      syncSetupIfActive(current.meetingTitle, nextAgenda, parseKeywords(current.keywordsInput));
    },
    [syncSetupIfActive],
  );

  const removeAgendaTopic = useCallback(
    (index: number) => {
      const current = stateRef.current;
      const nextAgenda = current.agendaTopics.filter((_, idx) => idx !== index);
      dispatch({ type: 'REMOVE_AGENDA_TOPIC', index });
      syncSetupIfActive(current.meetingTitle, nextAgenda, parseKeywords(current.keywordsInput));
    },
    [syncSetupIfActive],
  );

  const toggleAgendaCovered = useCallback((id: string) => {
    dispatch({ type: 'TOGGLE_AGENDA_COVERED', id });
  }, []);

  const applyPulse = useCallback((pulse: FacilitatorPulse, timestampMs: number) => {
    dispatch({ type: 'APPLY_PULSE', pulse, timestampMs });
  }, []);

  const startOrStopRecording = useCallback(async () => {
    const current = stateRef.current;

    if (current.recordingState === 'recording') {
      if (!current.sessionId) return;
      dispatch({ type: 'SET_STOPPING' });
      const stopResp = (await chrome.runtime.sendMessage({
        type: 'STOP_RECORDING',
        sessionId: current.sessionId,
        apiBaseUrl: DEFAULT_API_BASE_URL,
        outputLanguage: insightLanguageRef.current,
      })) as StopRecordingResponse | undefined;
      if (stopResp && !stopResp.ok && stopResp.error) {
        dispatch({ type: 'FATAL_ERROR' });
        showSnackbar(stopResp.error, 'error');
      }
      return;
    }

    if (current.recordingState !== 'idle') return;

    const micReady = await ensureMicPermission();
    if (!micReady) return;

    const healthy = await checkBackendHealth();
    if (!healthy) {
      showSnackbar(
        'Backend is offline. Run `uv run fastapi dev app/main.py` inside backend/.',
        'error',
      );
      return;
    }

    try {
      const created = await createSession(
        {
          title: current.meetingTitle,
          agenda: current.agendaTopics,
          keywords: parseKeywords(current.keywordsInput),
          localSpeakerName: current.localSpeakerName,
        },
        DEFAULT_API_BASE_URL,
      );

      dispatch({
        type: 'RESET_FOR_NEW_SESSION',
        sessionId: created.session_id,
        agenda: created.agenda,
      });
      onResetSessionTracking();

      const startResp = (await chrome.runtime.sendMessage({
        type: 'START_RECORDING',
        sessionId: created.session_id,
        apiBaseUrl: DEFAULT_API_BASE_URL,
        localSpeakerName: created.local_speaker_name,
        noiseReductionEnabled: noiseReductionRef.current,
      })) as StartRecordingResponse | undefined;

      if (!startResp?.ok) {
        dispatch({ type: 'FATAL_ERROR' });
        showSnackbar(
          startResp?.error ?? 'Could not start recording. Open a Google Meet tab first.',
          'error',
        );
        return;
      }

      dispatch({
        type: 'RECORDING_STATE_CHANGED',
        state: 'recording',
        finalizationStage: null,
        sessionId: created.session_id,
        startedAtMs: startResp.startedAtMs ?? Date.now(),
      });
      onSessionStarted();
      showSnackbar('Live dual-stream bilingual facilitator started.');
    } catch (error) {
      dispatch({ type: 'FATAL_ERROR' });
      showSnackbar(
        error instanceof Error ? error.message : 'Failed to initialize session.',
        'error',
      );
    }
  }, [
    checkBackendHealth,
    ensureMicPermission,
    onResetSessionTracking,
    onSessionStarted,
    showSnackbar,
  ]);

  const uploadDemoAudio = useCallback(
    async (file: File) => {
      const healthy = await checkBackendHealth();
      if (!healthy) {
        showSnackbar(
          'Backend is offline. Start FastAPI at http://localhost:8000 before uploading demo audio.',
          'error',
        );
        return;
      }

      const current = stateRef.current;
      dispatch({ type: 'SET_UPLOADING_DEMO', uploading: true });
      showSnackbar(`Analyzing demo audio "${file.name}" via Gemini File API…`);

      try {
        const created = await createSession(
          {
            title:
              current.meetingTitle === 'Google Meet Session'
                ? file.name.replace(/\.[^.]+$/, '')
                : current.meetingTitle,
            agenda: current.agendaTopics,
            keywords: parseKeywords(current.keywordsInput),
            localSpeakerName: current.localSpeakerName,
          },
          DEFAULT_API_BASE_URL,
        );

        dispatch({
          type: 'RESET_FOR_NEW_SESSION',
          sessionId: created.session_id,
          agenda: created.agenda,
        });
        onResetSessionTracking();

        const report = await finalizeWithDemoAudio(
          created.session_id,
          file,
          insightLanguageRef.current,
          created.title,
          DEFAULT_API_BASE_URL,
        );

        dispatch({
          type: 'FINALIZATION_COMPLETE',
          report,
          timestampMs: Date.now(),
        });
        onSessionFinalized();
        showSnackbar('Demo audio analyzed! Explore Transcript, Facilitator, and Ask Meeting.');
      } catch (error) {
        showSnackbar(
          error instanceof Error ? error.message : 'Demo audio upload failed.',
          'error',
        );
      } finally {
        dispatch({ type: 'SET_UPLOADING_DEMO', uploading: false });
      }
    },
    [checkBackendHealth, onResetSessionTracking, onSessionFinalized, showSnackbar],
  );

  const askQuestion = useCallback(
    async (question: string) => {
      const activeSessionId = stateRef.current.sessionId;
      if (!activeSessionId) {
        showSnackbar('Start a meeting or upload demo audio first.', 'error');
        return;
      }

      dispatch({
        type: 'ADD_CHAT_MESSAGE',
        message: { id: `user-${Date.now()}`, role: 'user', text: question },
      });
      dispatch({ type: 'SET_ASKING', isAsking: true });

      try {
        const response = await askMeetingQuestion(
          activeSessionId,
          question,
          insightLanguageRef.current,
          DEFAULT_API_BASE_URL,
        );
        dispatch({
          type: 'ADD_CHAT_MESSAGE',
          message: {
            id: `ai-${Date.now()}`,
            role: 'assistant',
            text: response.answer,
            citations: response.citations,
            languageDetected: response.language_detected,
          },
        });
      } catch (error) {
        showSnackbar(
          error instanceof Error ? error.message : 'Could not answer question.',
          'error',
        );
      } finally {
        dispatch({ type: 'SET_ASKING', isAsking: false });
      }
    },
    [showSnackbar],
  );

  return {
    state,
    setMeetingTitle,
    setKeywordsInput,
    addAgendaTopic,
    removeAgendaTopic,
    toggleAgendaCovered,
    applyPulse,
    startOrStopRecording,
    uploadDemoAudio,
    askQuestion,
  };
}
