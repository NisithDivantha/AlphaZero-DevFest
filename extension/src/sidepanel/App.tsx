import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
} from 'react';
import type {
  AgendaItem,
  AskCitation,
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
} from '../shared/messages';
import {
  DEFAULT_API_BASE_URL,
  askMeetingQuestion,
  checkBackendHealth,
  createSession,
  finalizeWithDemoAudio,
  requestFacilitatorPulse,
  updateSessionSetup,
} from './api/client';
import { AskMeetingTab, type ChatMessage } from './components/AskMeetingTab';
import { FacilitatorTab } from './components/FacilitatorTab';
import {
  ChatIcon,
  ChecklistIcon,
  LockIcon,
  MicIcon,
  StopCircleIcon,
  TranscriptIcon,
  UploadAudioIcon,
} from './components/Icons';
import { Snackbar, type SnackbarNotice } from './components/Snackbar';
import { TopAppBar } from './components/TopAppBar';
import { TranscriptTab } from './components/TranscriptTab';
import { useLocalMicMeter } from './hooks/useLocalMicMeter';
import { buildFollowUpEmail, buildMarkdownExport } from './utils/exportFormatters';

type ActiveTab = 'transcript' | 'facilitator' | 'ask';
type ThemeMode = 'dark' | 'light';

const THEME_STORAGE_KEY = 'facilitatorTheme';
const NOISE_REDUCTION_STORAGE_KEY = 'facilitatorNoiseReduction';
const PULSE_AUTO_REFRESH_MS = 60_000;

function mergeTranscriptSegments(
  existing: TranscriptSegment[],
  incoming: TranscriptSegment[],
): TranscriptSegment[] {
  const byId = new Map<string, TranscriptSegment>();
  for (const seg of existing) {
    byId.set(seg.id, seg);
  }
  for (const seg of incoming) {
    byId.set(seg.id, seg);
  }
  return Array.from(byId.values()).sort(
    (a, b) => a.timestamp_sec - b.timestamp_sec || a.id.localeCompare(b.id),
  );
}

function mergeUniqueSpeakers(...lists: Array<Array<string | null | undefined> | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const name = raw?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(name);
    }
  }
  return result;
}

export default function App(): ReactElement {
  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [noiseReductionEnabled, setNoiseReductionEnabled] = useState(true);
  const [insightLanguage, setInsightLanguage] = useState<InsightLanguage>('English');
  const [activeTab, setActiveTab] = useState<ActiveTab>('transcript');

  const [backendOnline, setBackendOnline] = useState(true);
  const [recordingState, setRecordingState] = useState<RecordingState>('idle');
  const [finalizationStage, setFinalizationStage] = useState<FinalizationStage>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [startedAtMs, setStartedAtMs] = useState<number | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  const [meetingTitle, setMeetingTitle] = useState('Google Meet Session');
  const [agendaTopics, setAgendaTopics] = useState<string[]>([]);
  const [keywordsInput, setKeywordsInput] = useState('');
  const [localSpeakerName, setLocalSpeakerName] = useState('You');

  const [activeSpeakers, setActiveSpeakers] = useState<string[]>([]);
  const [detectedSpeakers, setDetectedSpeakers] = useState<string[]>([]);
  const [mutedSpeakers, setMutedSpeakers] = useState<string[]>([]);
  const [isLiveOverlap, setIsLiveOverlap] = useState(false);
  const [isOnMeetTab, setIsOnMeetTab] = useState(false);
  const [localUserMuted, setLocalUserMuted] = useState(false);
  const [clipsSent, setClipsSent] = useState(0);
  const [inFlightClips, setInFlightClips] = useState(0);
  const [totalTokensUsed, setTotalTokensUsed] = useState(0);

  const recordingStateRef = useRef<RecordingState>(recordingState);
  recordingStateRef.current = recordingState;

  const [segments, setSegments] = useState<TranscriptSegment[]>([]);
  const [pulse, setPulse] = useState<FacilitatorPulse | null>(null);
  const [agendaItems, setAgendaItems] = useState<AgendaItem[]>([]);
  const [finalReport, setFinalReport] = useState<FinalMeetingReport | null>(null);
  const [isRefreshingPulse, setIsRefreshingPulse] = useState(false);
  const [lastPulseAtMs, setLastPulseAtMs] = useState<number | null>(null);
  const [nextPulseInSec, setNextPulseInSec] = useState<number | null>(null);
  const [isUploadingDemo, setIsUploadingDemo] = useState(false);
  const [micPermission, setMicPermission] = useState<'granted' | 'prompt' | 'denied'>('prompt');

  const [liveTalkTimeBySpeaker, setLiveTalkTimeBySpeaker] = useState<Record<string, number>>({});
  const [highlightedCitation, setHighlightedCitation] = useState<{
    citation: AskCitation;
    nonce: number;
  } | null>(null);

  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [isAsking, setIsAsking] = useState(false);

  const sessionIdRef = useRef<string | null>(sessionId);
  sessionIdRef.current = sessionId;
  const insightLanguageRef = useRef<InsightLanguage>(insightLanguage);
  insightLanguageRef.current = insightLanguage;
  const segmentsCountRef = useRef<number>(segments.length);
  segmentsCountRef.current = segments.length;
  const isRefreshingPulseRef = useRef<boolean>(isRefreshingPulse);
  isRefreshingPulseRef.current = isRefreshingPulse;
  const lastPulsedSegmentCountRef = useRef<number>(0);
  const nextPulseAtMsRef = useRef<number | null>(null);
  const liveTalkTimeRef = useRef<Record<string, number>>({});

  const [snackbar, setSnackbar] = useState<SnackbarNotice | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const snackbarTimerRef = useRef<number | null>(null);

  const showSnackbar = useCallback(
    (message: string, variant: 'default' | 'error' = 'default') => {
      if (snackbarTimerRef.current !== null) {
        window.clearTimeout(snackbarTimerRef.current);
      }
      setSnackbar({ id: Date.now(), message, variant });
      snackbarTimerRef.current = window.setTimeout(() => {
        setSnackbar(null);
      }, 4500);
    },
    [],
  );

  // Load persisted theme & noise reduction preferences
  useEffect(() => {
    void (async () => {
      try {
        const stored = await chrome.storage.local.get([
          THEME_STORAGE_KEY,
          NOISE_REDUCTION_STORAGE_KEY,
        ]);
        const savedTheme = stored[THEME_STORAGE_KEY];
        if (savedTheme === 'light' || savedTheme === 'dark') {
          setTheme(savedTheme);
        }
        if (typeof stored[NOISE_REDUCTION_STORAGE_KEY] === 'boolean') {
          setNoiseReductionEnabled(stored[NOISE_REDUCTION_STORAGE_KEY]);
        }
      } catch {
        // Ignore storage unavailable outside extension context
      }
    })();
  }, []);

  const handleToggleNoiseReduction = useCallback((nextEnabled: boolean) => {
    setNoiseReductionEnabled(nextEnabled);
    try {
      void chrome.storage.local.set({ [NOISE_REDUCTION_STORAGE_KEY]: nextEnabled });
    } catch {
      // Ignore outside extension context
    }
    void chrome.runtime
      .sendMessage({
        type: 'SET_NOISE_REDUCTION',
        enabled: nextEnabled,
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      void chrome.storage.local.set({ [THEME_STORAGE_KEY]: theme });
    } catch {
      // Ignore outside extension context
    }
  }, [theme]);

  // Backend health polling
  useEffect(() => {
    let active = true;
    const poll = async () => {
      const ok = await checkBackendHealth(DEFAULT_API_BASE_URL);
      if (active) setBackendOnline(ok);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  // Hydrate live recording status from service worker when panel opens
  useEffect(() => {
    void (async () => {
      try {
        const status = (await chrome.runtime.sendMessage({
          type: 'GET_RECORDING_STATUS',
        })) as RecordingStatusSnapshot | undefined;
        if (!status) return;
        setRecordingState(status.state);
        setFinalizationStage(status.finalizationStage ?? null);
        if (status.sessionId) setSessionId(status.sessionId);
        if (status.startedAtMs) setStartedAtMs(status.startedAtMs);
        setActiveSpeakers(status.activeSpeakers ?? []);
        setDetectedSpeakers(status.detectedSpeakers ?? []);
        setMutedSpeakers(status.mutedSpeakers ?? []);
        setIsLiveOverlap(Boolean(status.isOverlap));
        setIsOnMeetTab(Boolean(status.isOnMeetTab));
        setLocalUserMuted(Boolean(status.localUserMuted));
        setClipsSent(status.clipsSent ?? 0);
        setInFlightClips(status.inFlightClips ?? 0);
        setTotalTokensUsed(status.totalTokensUsed ?? 0);
        if (status.localUserName) setLocalSpeakerName(status.localUserName);
      } catch {
        // Service worker may not be awake yet
      }
    })();
  }, []);

  // Check persistent microphone permission state for this extension origin
  const refreshMicPermissionState = useCallback(async (): Promise<'granted' | 'prompt' | 'denied'> => {
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      const mapped =
        status.state === 'granted' || status.state === 'denied' ? status.state : 'prompt';
      setMicPermission(mapped);
      return mapped;
    } catch {
      return 'prompt';
    }
  }, []);

  useEffect(() => {
    void refreshMicPermissionState();
  }, [refreshMicPermissionState]);

  const openMicPermissionTab = useCallback(async () => {
    const baseUrl = chrome.runtime.getURL('src/permissions/micPermission.html');
    let returnTab: chrome.tabs.Tab | undefined;

    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      returnTab = activeTab;
      if (!returnTab) {
        const [lastFocusedTab] = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
        returnTab = lastFocusedTab;
      }
    } catch {
      // Fall back to opening the permission tab without opener context
    }

    if (returnTab?.url?.startsWith(baseUrl)) {
      showSnackbar('Click "Allow" in this tab to enable your local microphone.');
      return;
    }

    const targetUrl = new URL(baseUrl);
    if (returnTab?.id !== undefined) {
      targetUrl.searchParams.set('returnTabId', String(returnTab.id));
    }
    if (returnTab?.windowId !== undefined) {
      targetUrl.searchParams.set('returnWindowId', String(returnTab.windowId));
    }

    const createProperties: chrome.tabs.CreateProperties = {
      url: targetUrl.toString(),
      active: true,
    };
    if (returnTab?.windowId !== undefined) {
      createProperties.windowId = returnTab.windowId;
    }
    if (returnTab?.id !== undefined) {
      createProperties.openerTabId = returnTab.id;
    }
    if (returnTab?.index !== undefined) {
      createProperties.index = returnTab.index + 1;
    }

    await chrome.tabs.create(createProperties);
    showSnackbar('Click "Allow" in the opened tab to enable your local microphone.');
  }, [showSnackbar]);

  const ensureMicPermissionBeforeRecording = useCallback(async (): Promise<boolean> => {
    const state = await refreshMicPermissionState();
    if (state === 'granted') {
      return true;
    }

    // First attempt direct Side Panel prompt (works on some Chrome builds)
    try {
      const probeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of probeStream.getTracks()) {
        track.stop();
      }
      setMicPermission('granted');
      return true;
    } catch {
      // Chrome suppresses getUserMedia prompts inside offscreen & some side panels;
      // open our one-time extension permission tab so Chrome shows the native Allow dialog.
      await openMicPermissionTab();
      return false;
    }
  }, [openMicPermissionTab, refreshMicPermissionState]);

  const handleEnableMicClick = useCallback(async () => {
    const granted = await ensureMicPermissionBeforeRecording();
    if (granted) {
      showSnackbar('Microphone enabled! Your voice will be captured on its own local track.');
    }
  }, [ensureMicPermissionBeforeRecording, showSnackbar]);

  // Listen for relayed messages from service worker
  useEffect(() => {
    const listener = (message: BackgroundToSidePanelMessage) => {
      if (!message || typeof message !== 'object' || !('type' in message)) return;

      switch (message.type) {
        case 'RECORDING_STATE_CHANGED':
          setRecordingState(message.state);
          if (message.finalizationStage !== undefined) {
            setFinalizationStage(message.finalizationStage);
          } else if (message.state === 'idle' || message.state === 'recording') {
            setFinalizationStage(null);
          }
          if (message.sessionId) setSessionId(message.sessionId);
          setStartedAtMs(message.startedAtMs);
          if (message.state === 'idle' || message.state === 'stopping' || message.state === 'finalizing') {
            setActiveSpeakers([]);
            setIsLiveOverlap(false);
          }
          if (message.warning) {
            showSnackbar(message.warning);
          }
          break;

        case 'FINALIZATION_PROGRESS':
          setFinalizationStage(message.stage);
          setRecordingState(message.stage === 'generating_report' ? 'finalizing' : 'stopping');
          setActiveSpeakers([]);
          setIsLiveOverlap(false);
          break;

        case 'TRANSCRIPT_SEGMENTS_RECEIVED':
          setSegments((prev) => mergeTranscriptSegments(prev, message.segments));
          break;

        case 'TRANSCRIPTION_STATS_UPDATED':
          setClipsSent(message.clipsSent);
          setInFlightClips(message.inFlightClips);
          setTotalTokensUsed(message.totalTokensUsed);
          break;

        case 'ACTIVE_SPEAKERS_LIVE': {
          setActiveSpeakers(message.speakers);
          setIsLiveOverlap(message.isOverlap);
          if (message.localUserMuted !== undefined) {
            setLocalUserMuted(message.localUserMuted);
          }
          if (message.mutedSpeakers !== undefined) {
            setMutedSpeakers(message.mutedSpeakers);
          }
          const incoming = mergeUniqueSpeakers(
            message.participants,
            message.speakers,
            message.localUserName ? [message.localUserName] : [],
          );
          if (recordingStateRef.current === 'recording') {
            setDetectedSpeakers((prev) => mergeUniqueSpeakers(prev, incoming));
          } else {
            setDetectedSpeakers(incoming);
          }
          if (message.localUserName) {
            setLocalSpeakerName(message.localUserName);
          }
          break;
        }

        case 'MEET_TAB_STATUS':
          setIsOnMeetTab(message.isOnMeetTab);
          break;

        case 'FINALIZATION_COMPLETE':
          setFinalReport(message.report);
          setPulse(message.report.facilitator);
          setLastPulseAtMs(Date.now());
          if (message.report.clean_transcript.length > 0) {
            setSegments(message.report.clean_transcript);
          }
          if (message.report.facilitator.agenda_updates.length > 0) {
            setAgendaItems(message.report.facilitator.agenda_updates);
          }
          setFinalizationStage(null);
          setRecordingState('idle');
          setActiveTab('facilitator');
          showSnackbar('Meeting finalized! Clean transcript, summary, and email are ready.');
          break;

        case 'EXTENSION_WARNING':
          showSnackbar(message.message);
          break;

        case 'MIC_PERMISSION_GRANTED':
          setMicPermission('granted');
          showSnackbar('Microphone enabled! Your voice will be captured on its own local track.');
          break;

        case 'EXTENSION_ERROR':
          showSnackbar(message.message, 'error');
          if (!message.recoverable) {
            setFinalizationStage(null);
            setRecordingState('idle');
          }
          break;
      }
    };

    chrome.runtime.onMessage.addListener(listener);
    return () => {
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [showSnackbar]);

  // Live recording timer
  useEffect(() => {
    if (recordingState !== 'recording' || !startedAtMs) {
      if (recordingState === 'idle') setElapsedSec(0);
      return;
    }
    const updateElapsed = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [recordingState, startedAtMs]);

  const parsedKeywords = useMemo(
    () =>
      keywordsInput
        .split(',')
        .map((kw) => kw.trim())
        .filter(Boolean),
    [keywordsInput],
  );

  // Refresh Facilitator Pulse handler (uses refs so the 60s interval never resets when segments arrive)
  const handleRefreshPulse = useCallback(
    async (silent = false) => {
      const activeSessionId = sessionIdRef.current;
      const segCount = segmentsCountRef.current;
      if (!activeSessionId || segCount === 0 || isRefreshingPulseRef.current) return;

      const lang = insightLanguageRef.current;
      isRefreshingPulseRef.current = true;
      setIsRefreshingPulse(true);
      try {
        const nextPulse = await requestFacilitatorPulse(
          activeSessionId,
          lang,
          DEFAULT_API_BASE_URL,
        );
        setPulse(nextPulse);
        setLastPulseAtMs(Date.now());
        lastPulsedSegmentCountRef.current = segCount;
        if (recordingStateRef.current === 'recording') {
          nextPulseAtMsRef.current = Date.now() + PULSE_AUTO_REFRESH_MS;
          setNextPulseInSec(Math.round(PULSE_AUTO_REFRESH_MS / 1000));
        }
        if (nextPulse.agenda_updates.length > 0) {
          setAgendaItems(nextPulse.agenda_updates);
        }
        if (!silent) {
          showSnackbar(`Facilitator pulse refreshed (${lang}).`);
        }
      } catch (error) {
        if (!silent) {
          showSnackbar(
            error instanceof Error ? error.message : 'Unable to refresh facilitator pulse.',
            'error',
          );
        }
      } finally {
        isRefreshingPulseRef.current = false;
        setIsRefreshingPulse(false);
      }
    },
    [showSnackbar],
  );

  // Auto-refresh Facilitator Pulse every 60s during live recording without resetting on new segments
  useEffect(() => {
    if (recordingState !== 'recording' || !sessionId) {
      nextPulseAtMsRef.current = null;
      setNextPulseInSec(null);
      return;
    }

    nextPulseAtMsRef.current = Date.now() + PULSE_AUTO_REFRESH_MS;
    setNextPulseInSec(Math.round(PULSE_AUTO_REFRESH_MS / 1000));

    const timer = window.setInterval(() => {
      const targetAt = nextPulseAtMsRef.current;
      if (!targetAt) return;
      const remainingMs = targetAt - Date.now();
      if (remainingMs <= 0) {
        nextPulseAtMsRef.current = Date.now() + PULSE_AUTO_REFRESH_MS;
        setNextPulseInSec(Math.round(PULSE_AUTO_REFRESH_MS / 1000));
        if (
          segmentsCountRef.current > 0 &&
          segmentsCountRef.current !== lastPulsedSegmentCountRef.current &&
          !isRefreshingPulseRef.current
        ) {
          void handleRefreshPulse(true);
        }
      } else {
        setNextPulseInSec(Math.ceil(remainingMs / 1000));
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [handleRefreshPulse, recordingState, sessionId]);

  // Allow the next 60s pulse (or manual refresh) to regenerate when insight language changes
  useEffect(() => {
    lastPulsedSegmentCountRef.current = -1;
  }, [insightLanguage]);

  // Sync setup changes to active backend session
  const syncSetupIfActive = useCallback(
    (nextTitle: string, nextAgenda: string[], nextKeywords: string[]) => {
      if (!sessionId) return;
      void updateSessionSetup(
        sessionId,
        {
          title: nextTitle,
          agenda: nextAgenda,
          keywords: nextKeywords,
          localSpeakerName,
        },
        DEFAULT_API_BASE_URL,
      )
        .then((res) => setAgendaItems(res.agenda))
        .catch(() => {});
    },
    [localSpeakerName, sessionId],
  );

  const handleAddAgendaTopic = (topic: string) => {
    const next = [...agendaTopics, topic];
    setAgendaTopics(next);
    setAgendaItems((prev) => [
      ...prev,
      { id: `local-ag-${Date.now()}`, topic, covered: false, notes: null },
    ]);
    syncSetupIfActive(meetingTitle, next, parsedKeywords);
  };

  const handleRemoveAgendaTopic = (index: number) => {
    const removed = agendaTopics[index];
    const next = agendaTopics.filter((_, idx) => idx !== index);
    setAgendaTopics(next);
    setAgendaItems((prev) => prev.filter((item) => item.topic !== removed));
    syncSetupIfActive(meetingTitle, next, parsedKeywords);
  };

  const handleToggleAgendaCovered = (id: string) => {
    setAgendaItems((prev) =>
      prev.map((item) => (item.id === id ? { ...item, covered: !item.covered } : item)),
    );
    setPulse((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        agenda_updates: prev.agenda_updates.map((item) =>
          item.id === id ? { ...item, covered: !item.covered } : item,
        ),
      };
    });
  };

  const handleStartOrStop = async () => {
    if (recordingState === 'recording') {
      if (!sessionId) return;
      setRecordingState('stopping');
      setFinalizationStage('stopping_audio');
      const stopResp = (await chrome.runtime.sendMessage({
        type: 'STOP_RECORDING',
        sessionId,
        apiBaseUrl: DEFAULT_API_BASE_URL,
        outputLanguage: insightLanguage,
      })) as StopRecordingResponse | undefined;
      if (stopResp && !stopResp.ok && stopResp.error) {
        setFinalizationStage(null);
        setRecordingState('idle');
        showSnackbar(stopResp.error, 'error');
      }
      return;
    }

    if (recordingState !== 'idle') return;

    const micReady = await ensureMicPermissionBeforeRecording();
    if (!micReady) {
      return;
    }

    const healthy = await checkBackendHealth(DEFAULT_API_BASE_URL);
    setBackendOnline(healthy);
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
          title: meetingTitle,
          agenda: agendaTopics,
          keywords: parsedKeywords,
          localSpeakerName,
        },
        DEFAULT_API_BASE_URL,
      );

      setSessionId(created.session_id);
      setAgendaItems(created.agenda);
      setSegments([]);
      setDetectedSpeakers([]);
      setClipsSent(0);
      setInFlightClips(0);
      setTotalTokensUsed(0);
      setPulse(null);
      setFinalReport(null);
      setLastPulseAtMs(null);
      setFinalizationStage(null);
      lastPulsedSegmentCountRef.current = 0;
      liveTalkTimeRef.current = {};
      setLiveTalkTimeBySpeaker({});
      setHighlightedCitation(null);
      setChatMessages([]);

      const startResp = (await chrome.runtime.sendMessage({
        type: 'START_RECORDING',
        sessionId: created.session_id,
        apiBaseUrl: DEFAULT_API_BASE_URL,
        localSpeakerName: created.local_speaker_name,
        noiseReductionEnabled,
      })) as StartRecordingResponse | undefined;

      if (!startResp?.ok) {
        showSnackbar(
          startResp?.error ?? 'Could not start recording. Open a Google Meet tab first.',
          'error',
        );
        return;
      }

      setActiveTab('transcript');
      showSnackbar('Live dual-stream bilingual facilitator started.');
    } catch (error) {
      showSnackbar(
        error instanceof Error ? error.message : 'Failed to initialize session.',
        'error',
      );
    }
  };

  const handleDemoFileSelected = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    const healthy = await checkBackendHealth(DEFAULT_API_BASE_URL);
    setBackendOnline(healthy);
    if (!healthy) {
      showSnackbar(
        'Backend is offline. Start FastAPI at http://localhost:8000 before uploading demo audio.',
        'error',
      );
      return;
    }

    setIsUploadingDemo(true);
    showSnackbar(`Analyzing demo audio "${file.name}" via Gemini File API…`);

    try {
      const created = await createSession(
        {
          title: meetingTitle === 'Google Meet Session' ? file.name.replace(/\.[^.]+$/, '') : meetingTitle,
          agenda: agendaTopics,
          keywords: parsedKeywords,
          localSpeakerName,
        },
        DEFAULT_API_BASE_URL,
      );

      setSessionId(created.session_id);
      setAgendaItems(created.agenda);
      setDetectedSpeakers([]);
      setClipsSent(0);
      setInFlightClips(0);
      setTotalTokensUsed(0);
      setLastPulseAtMs(null);
      lastPulsedSegmentCountRef.current = 0;
      liveTalkTimeRef.current = {};
      setLiveTalkTimeBySpeaker({});
      setHighlightedCitation(null);
      setChatMessages([]);

      const report = await finalizeWithDemoAudio(
        created.session_id,
        file,
        insightLanguage,
        created.title,
        DEFAULT_API_BASE_URL,
      );

      setFinalReport(report);
      setPulse(report.facilitator);
      setSegments(report.clean_transcript);
      if (report.facilitator.agenda_updates.length > 0) {
        setAgendaItems(report.facilitator.agenda_updates);
      }
      setActiveTab('facilitator');
      showSnackbar('Demo audio analyzed! Explore Transcript, Facilitator, and Ask Meeting.');
    } catch (error) {
      showSnackbar(
        error instanceof Error ? error.message : 'Demo audio upload failed.',
        'error',
      );
    } finally {
      setIsUploadingDemo(false);
    }
  };

  const handleAskQuestion = async (question: string) => {
    if (!sessionId) {
      showSnackbar('Start a meeting or upload demo audio first.', 'error');
      return;
    }

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: question,
    };
    setChatMessages((prev) => [...prev, userMsg]);
    setIsAsking(true);

    try {
      const response = await askMeetingQuestion(
        sessionId,
        question,
        insightLanguage,
        DEFAULT_API_BASE_URL,
      );
      const assistantMsg: ChatMessage = {
        id: `ai-${Date.now()}`,
        role: 'assistant',
        text: response.answer,
        citations: response.citations,
        languageDetected: response.language_detected,
      };
      setChatMessages((prev) => [...prev, assistantMsg]);
    } catch (error) {
      showSnackbar(
        error instanceof Error ? error.message : 'Could not answer question.',
        'error',
      );
    } finally {
      setIsAsking(false);
    }
  };

  const handleCopyMarkdown = async () => {
    const md = buildMarkdownExport({
      title: finalReport?.title ?? meetingTitle,
      pulse,
      agendaItems,
      segments,
      finalReport,
    });
    try {
      await navigator.clipboard.writeText(md);
      showSnackbar('Markdown report copied to clipboard.');
    } catch {
      showSnackbar('Clipboard write blocked by browser permissions.', 'error');
    }
  };

  const handleCopyFollowUpEmail = async () => {
    const email = buildFollowUpEmail({
      title: finalReport?.title ?? meetingTitle,
      pulse,
      finalReport,
    });
    try {
      await navigator.clipboard.writeText(email);
      showSnackbar('Follow-up email copied to clipboard.');
    } catch {
      showSnackbar('Clipboard write blocked by browser permissions.', 'error');
    }
  };

  const handleDownloadMarkdown = () => {
    const md = buildMarkdownExport({
      title: finalReport?.title ?? meetingTitle,
      pulse,
      agendaItems,
      segments,
      finalReport,
    });
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const safeSlug = (finalReport?.title ?? meetingTitle)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    link.href = url;
    link.download = `${safeSlug || 'meeting-report'}.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    showSnackbar('Downloaded Markdown report (.md).');
  };

  const isBusyTransition =
    recordingState === 'starting' ||
    recordingState === 'stopping' ||
    recordingState === 'finalizing' ||
    isUploadingDemo;

  const hasExportableContent = Boolean(finalReport || pulse || segments.length > 0);
  const hasStartedFacilitator =
    recordingState !== 'idle' || Boolean(sessionId) || isUploadingDemo;

  // Live read-only mic waveform & local voice activity whenever unmuted on Google Meet
  const isStoppingOrFinalizing =
    recordingState === 'stopping' || recordingState === 'finalizing';
  const shouldMonitorLocalMic =
    micPermission === 'granted' &&
    !isStoppingOrFinalizing &&
    (isOnMeetTab || recordingState === 'recording') &&
    !localUserMuted;
  const micMeter = useLocalMicMeter(shouldMonitorLocalMic, noiseReductionEnabled);

  const effectiveActiveSpeakers = useMemo(() => {
    if (isStoppingOrFinalizing) return [];
    const localKey = localSpeakerName.trim().toLowerCase();
    const filteredDom = localUserMuted
      ? activeSpeakers.filter((name) => {
          const lower = name.trim().toLowerCase();
          return lower !== localKey && lower !== 'you';
        })
      : activeSpeakers;

    if (!localUserMuted && micMeter.isSpeaking) {
      return mergeUniqueSpeakers(filteredDom, [localSpeakerName]);
    }
    return filteredDom;
  }, [activeSpeakers, isStoppingOrFinalizing, localSpeakerName, localUserMuted, micMeter.isSpeaking]);

  const effectiveActiveSpeakersRef = useRef<string[]>(effectiveActiveSpeakers);
  effectiveActiveSpeakersRef.current = effectiveActiveSpeakers;

  // Accumulate live speaker talk-time seconds during active recording
  useEffect(() => {
    if (recordingState !== 'recording') return;

    let lastTickMs = Date.now();
    let ticksSinceFlush = 0;

    const timer = window.setInterval(() => {
      const now = Date.now();
      const dtSec = Math.min(1, Math.max(0, (now - lastTickMs) / 1000));
      lastTickMs = now;

      const speakersNow = effectiveActiveSpeakersRef.current;
      let changed = false;
      for (const rawName of speakersNow) {
        const key = rawName.trim().toLowerCase();
        if (!key) continue;
        liveTalkTimeRef.current[key] = (liveTalkTimeRef.current[key] ?? 0) + dtSec;
        changed = true;
      }

      ticksSinceFlush += 1;
      if (changed && ticksSinceFlush >= 4) {
        ticksSinceFlush = 0;
        setLiveTalkTimeBySpeaker({ ...liveTalkTimeRef.current });
      }
    }, 250);

    return () => {
      window.clearInterval(timer);
      setLiveTalkTimeBySpeaker({ ...liveTalkTimeRef.current });
    };
  }, [recordingState]);

  // Combine live DOM/mic talk time with transcript-based fallback (for demo audio or off-grid speakers)
  const speakerTalkTimeSec = useMemo(() => {
    const totals: Record<string, number> = { ...liveTalkTimeBySpeaker };

    if (segments.length > 0) {
      const estimatedFromTranscript: Record<string, number> = {};
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        const key = seg.speaker.trim().toLowerCase();
        if (!key) continue;
        const wordCount = seg.text.trim().split(/\s+/).filter(Boolean).length;
        let estSec = Math.max(2, Math.min(15, wordCount / 2.3));
        const nextSame = segments.slice(i + 1).find((s) => s.speaker.trim().toLowerCase() === key);
        if (nextSame && nextSame.timestamp_sec > seg.timestamp_sec) {
          estSec = Math.min(estSec, Math.max(1.5, nextSame.timestamp_sec - seg.timestamp_sec));
        }
        estimatedFromTranscript[key] = (estimatedFromTranscript[key] ?? 0) + estSec;
      }

      for (const [key, estSec] of Object.entries(estimatedFromTranscript)) {
        if ((totals[key] ?? 0) < 0.5) {
          totals[key] = estSec;
        }
      }
    }

    return totals;
  }, [liveTalkTimeBySpeaker, segments]);

  const handleSelectCitation = useCallback((citation: AskCitation) => {
    setHighlightedCitation({ citation, nonce: Date.now() });
    setActiveTab('transcript');
  }, []);

  const transitionStatus = useMemo(() => {
    if (isUploadingDemo) {
      return {
        title: 'Analyzing demo audio with Gemini…',
        detail: 'Generating transcript, facilitator insights, and follow-up email',
        step: 'Processing',
      };
    }
    if (recordingState === 'starting') {
      return {
        title: 'Starting Facilitator…',
        detail: 'Connecting tab audio, local microphone, and speaker observer',
        step: 'Connecting',
      };
    }
    if (recordingState === 'stopping' || finalizationStage === 'stopping_audio') {
      return {
        title: 'Stopping audio capture…',
        detail: 'Finishing pending clips before generating your report',
        step: 'Step 1 of 2',
      };
    }
    if (recordingState === 'finalizing' || finalizationStage === 'generating_report') {
      return {
        title: 'Generating final report with Gemini…',
        detail: 'Creating clean transcript, summary, action items & follow-up email',
        step: 'Step 2 of 2',
      };
    }
    return null;
  }, [finalizationStage, isUploadingDemo, recordingState]);

  const effectiveIsOverlap = isLiveOverlap || effectiveActiveSpeakers.length > 1;

  const effectiveMutedSpeakers = useMemo(() => {
    const localKey = localSpeakerName.trim().toLowerCase();
    const filtered = mutedSpeakers.filter((name) => {
      const key = name.trim().toLowerCase();
      if (!localUserMuted && (key === localKey || key === 'you')) {
        return false;
      }
      return !effectiveActiveSpeakers.some((s) => s.trim().toLowerCase() === key);
    });
    if (localUserMuted) {
      return mergeUniqueSpeakers(filtered, [localSpeakerName]);
    }
    return filtered;
  }, [effectiveActiveSpeakers, localSpeakerName, localUserMuted, mutedSpeakers]);

  const allDetectedSpeakers = useMemo(() => {
    const transcriptSpeakers: string[] = [];
    for (const seg of segments) {
      transcriptSpeakers.push(seg.speaker);
      if (seg.overlap_speakers.length > 0) {
        transcriptSpeakers.push(...seg.overlap_speakers);
      }
    }
    return mergeUniqueSpeakers(detectedSpeakers, effectiveActiveSpeakers, transcriptSpeakers);
  }, [detectedSpeakers, effectiveActiveSpeakers, segments]);

  return (
    <div className="app-shell">
      <TopAppBar
        theme={theme}
        onToggleTheme={() => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'))}
        recordingState={isUploadingDemo ? 'finalizing' : recordingState}
        elapsedSec={elapsedSec}
        backendOnline={backendOnline}
      />

      <div className="m3-tabs-wrap">
        <nav className="m3-tabs" role="tablist" aria-label="Facilitator views">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'transcript'}
            className={`m3-tab${activeTab === 'transcript' ? ' m3-tab--active' : ''}`}
            onClick={() => setActiveTab('transcript')}
          >
            <TranscriptIcon size={15} />
            <span>Transcript</span>
            {segments.length > 0 && <span className="tab-badge">{segments.length}</span>}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'facilitator'}
            className={`m3-tab${activeTab === 'facilitator' ? ' m3-tab--active' : ''}${
              !hasStartedFacilitator ? ' m3-tab--locked' : ''
            }`}
            onClick={() => setActiveTab('facilitator')}
          >
            {hasStartedFacilitator ? <ChecklistIcon size={15} /> : <LockIcon size={13} />}
            <span>Facilitator</span>
            {pulse && pulse.action_items.length > 0 && (
              <span className="tab-badge">{pulse.action_items.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ask'}
            className={`m3-tab${activeTab === 'ask' ? ' m3-tab--active' : ''}${
              !hasStartedFacilitator ? ' m3-tab--locked' : ''
            }`}
            onClick={() => setActiveTab('ask')}
          >
            {hasStartedFacilitator ? <ChatIcon size={15} /> : <LockIcon size={13} />}
            <span>Ask Meeting</span>
          </button>
        </nav>
      </div>

      {transitionStatus && (
        <div className="status-transition-banner" role="status" aria-live="polite">
          <div className="status-transition-top">
            <span className="status-transition-title-wrap">
              <span className="typing-dots typing-dots--sm" aria-hidden="true">
                <span className="typing-dot" />
                <span className="typing-dot" />
                <span className="typing-dot" />
              </span>
              <span className="status-transition-title">{transitionStatus.title}</span>
            </span>
            <span className="status-transition-step">{transitionStatus.step}</span>
          </div>
          <p className="status-transition-detail">{transitionStatus.detail}</p>
        </div>
      )}

      <main className="panel-main">
        {activeTab === 'transcript' && (
          <TranscriptTab
            segments={segments}
            activeSpeakers={effectiveActiveSpeakers}
            detectedSpeakers={allDetectedSpeakers}
            mutedSpeakers={effectiveMutedSpeakers}
            speakerTalkTimeSec={speakerTalkTimeSec}
            highlightedCitation={highlightedCitation}
            localSpeakerName={localSpeakerName}
            localUserMuted={localUserMuted}
            micMeter={micMeter}
            clipsSent={clipsSent}
            inFlightClips={inFlightClips}
            totalTokensUsed={totalTokensUsed}
            isLiveOverlap={effectiveIsOverlap}
            isRecording={recordingState === 'recording'}
            isStoppingOrFinalizing={isStoppingOrFinalizing}
            isOnMeetTab={isOnMeetTab}
            micPermission={micPermission}
            onEnableMic={() => void handleEnableMicClick()}
            isUploadingDemo={isUploadingDemo}
            insightLanguage={insightLanguage}
            onChangeInsightLanguage={setInsightLanguage}
            noiseReductionEnabled={noiseReductionEnabled}
            onToggleNoiseReduction={handleToggleNoiseReduction}
            meetingTitle={meetingTitle}
            onChangeTitle={(next) => {
              setMeetingTitle(next);
              syncSetupIfActive(next, agendaTopics, parsedKeywords);
            }}
            agendaTopics={agendaTopics}
            onAddAgendaTopic={handleAddAgendaTopic}
            onRemoveAgendaTopic={handleRemoveAgendaTopic}
            keywordsInput={keywordsInput}
            onChangeKeywordsInput={(next) => {
              setKeywordsInput(next);
              const kwList = next
                .split(',')
                .map((k) => k.trim())
                .filter(Boolean);
              syncSetupIfActive(meetingTitle, agendaTopics, kwList);
            }}
          />
        )}

        {activeTab === 'facilitator' && (
          <FacilitatorTab
            pulse={pulse}
            finalReport={finalReport}
            agendaItems={agendaItems}
            insightLanguage={insightLanguage}
            onChangeInsightLanguage={setInsightLanguage}
            onToggleAgendaCovered={handleToggleAgendaCovered}
            onRefreshPulse={() => void handleRefreshPulse(false)}
            isRefreshingPulse={isRefreshingPulse}
            isRecording={recordingState === 'recording'}
            nextPulseInSec={nextPulseInSec}
            lastPulseAtMs={lastPulseAtMs}
            canRefresh={Boolean(sessionId && segments.length > 0)}
            onCopyMarkdown={() => void handleCopyMarkdown()}
            onCopyFollowUpEmail={() => void handleCopyFollowUpEmail()}
            onDownloadMarkdown={handleDownloadMarkdown}
            hasExportableContent={hasExportableContent}
            isLocked={!hasStartedFacilitator}
          />
        )}

        {activeTab === 'ask' && (
          <AskMeetingTab
            messages={chatMessages}
            onAskQuestion={handleAskQuestion}
            onSelectCitation={handleSelectCitation}
            isAsking={isAsking}
            hasTranscript={Boolean(sessionId && segments.length > 0)}
            isLocked={!hasStartedFacilitator}
          />
        )}
      </main>

      <footer className="bottom-action-dock" aria-label="Facilitator primary actions">
        <button
          type="button"
          className={`m3-btn m3-btn--dock-primary ${
            recordingState === 'recording' ? 'm3-btn--danger' : 'm3-btn--filled'
          }`}
          onClick={() => void handleStartOrStop()}
          disabled={isBusyTransition}
        >
          {recordingState === 'recording' ? (
            <>
              <StopCircleIcon size={18} />
              <span>Stop &amp; Finalize</span>
            </>
          ) : (
            <>
              <MicIcon size={18} />
              <span>
                {isUploadingDemo
                  ? 'Analyzing audio…'
                  : recordingState === 'finalizing'
                    ? 'Generating report…'
                    : recordingState === 'stopping'
                      ? 'Stopping capture…'
                      : recordingState === 'starting'
                        ? 'Starting…'
                        : 'Start Facilitator'}
              </span>
            </>
          )}
        </button>

        {recordingState === 'idle' && (
          <button
            type="button"
            className="m3-btn m3-btn--tonal m3-btn--dock-secondary"
            onClick={() => fileInputRef.current?.click()}
            disabled={isUploadingDemo}
            title="Upload demo audio (.mp3, .webm, .wav)"
            aria-label="Upload demo audio"
          >
            <UploadAudioIcon size={18} />
          </button>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,.mp3,.webm,.wav,.m4a,.ogg"
          style={{ display: 'none' }}
          onChange={(e) => void handleDemoFileSelected(e)}
        />
      </footer>

      <Snackbar notice={snackbar} onDismiss={() => setSnackbar(null)} />
    </div>
  );
}
