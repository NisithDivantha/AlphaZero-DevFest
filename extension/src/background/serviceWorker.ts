/**
 * Manifest V3 Service Worker for Bilingual Google Meet AI Facilitator.
 *
 * Manages Side Panel behavior, chrome.tabCapture stream acquisition, offscreen
 * document lifecycle, state locking in chrome.storage.session, and typed message
 * routing across Side Panel, Offscreen Audio Recorder, and Meet DOM Observer.
 */

import type {
  BackgroundToContentMessage,
  BackgroundToOffscreenMessage,
  BackgroundToSidePanelMessage,
  ExtensionMessage,
  FinalizationStage,
  InsightLanguage,
  RecordingState,
  RecordingStatusSnapshot,
  StartRecordingResponse,
  StopRecordingResponse,
} from '../shared/messages';
import type { CaptionConnectionState } from '../shared/captions';

const OFFSCREEN_DOCUMENT_PATH = 'src/offscreen/offscreen.html';
const SESSION_STORAGE_KEY = 'facilitatorRecordingSession';

interface StoredSessionState {
  state: RecordingState;
  finalizationStage: FinalizationStage;
  sessionId: string | null;
  apiBaseUrl: string;
  targetTabId: number | null;
  startedAtMs: number | null;
  micEnabled: boolean;
  activeSpeakers: string[];
  detectedSpeakers: string[];
  mutedSpeakers: string[];
  isOverlap: boolean;
  localUserName: string | null;
  localUserMuted: boolean;
  captionState: CaptionConnectionState;
  noiseReductionEnabled: boolean;
}

const DEFAULT_SESSION_STATE: StoredSessionState = {
  state: 'idle',
  finalizationStage: null,
  sessionId: null,
  apiBaseUrl: 'http://localhost:8000',
  targetTabId: null,
  startedAtMs: null,
  micEnabled: false,
  activeSpeakers: [],
  detectedSpeakers: [],
  mutedSpeakers: [],
  isOverlap: false,
  localUserName: null,
  localUserMuted: false,
  captionState: 'idle',
  noiseReductionEnabled: true,
};

function mergeSpeakerNames(...lists: Array<Array<string | null | undefined> | undefined>): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const name = raw?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(name);
    }
  }
  return merged;
}

// Use explicit action.onClicked so clicking the extension icon both opens the Side Panel
// AND grants activeTab invocation rights for chrome.tabCapture on the current Meet tab.
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.windowId !== undefined) {
    void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
  void syncActiveTabMeetPreview(tab);
});

let sessionWriteQueue: Promise<unknown> = Promise.resolve();

async function getSessionState(): Promise<StoredSessionState> {
  const result = await chrome.storage.session.get(SESSION_STORAGE_KEY);
  const stored = result[SESSION_STORAGE_KEY] as Partial<StoredSessionState> | undefined;
  return { ...DEFAULT_SESSION_STATE, ...stored };
}

function setSessionState(patch: Partial<StoredSessionState>): Promise<StoredSessionState> {
  const execute = async (): Promise<StoredSessionState> => {
    const current = await getSessionState();
    const next: StoredSessionState = { ...current, ...patch };
    await chrome.storage.session.set({ [SESSION_STORAGE_KEY]: next });
    return next;
  };
  const nextOp = sessionWriteQueue.then(execute, execute);
  sessionWriteQueue = nextOp.catch(() => {});
  return nextOp;
}

function broadcastToSidePanel(message: BackgroundToSidePanelMessage): void {
  void chrome.runtime.sendMessage(message).catch(() => {
    // Side panel may be temporarily closed; ignore disconnected receiver
  });
}

async function hasOffscreenDocument(): Promise<boolean> {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  const contexts = await chrome.runtime.getContexts({
    contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
    documentUrls: [offscreenUrl],
  });
  return contexts.length > 0;
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await hasOffscreenDocument()) {
    return;
  }
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: [chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
    justification:
      'Capture Google Meet tab audio (with playback loopback) and local microphone as two separate streams for live bilingual transcription.',
  });
}

async function closeOffscreenDocumentIfOpen(): Promise<void> {
  if (await hasOffscreenDocument()) {
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // Ignore if already closed
    }
  }
}

interface ContentSpeakerSnapshotResponse {
  ok?: boolean;
  speakers?: string[];
  isOverlap?: boolean;
  localUserName?: string;
  localUserMuted?: boolean;
  participants?: string[];
  mutedSpeakers?: string[];
}

function isMeetUrl(url?: string): boolean {
  return Boolean(url?.startsWith('https://meet.google.com/'));
}

async function queryFocusedActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  try {
    // In a service worker, lastFocusedWindow targets the user's active browser window reliably.
    const [lastFocused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (lastFocused) return lastFocused;
    const [queried] = await chrome.tabs.query({ active: true, currentWindow: true });
    return queried;
  } catch {
    return undefined;
  }
}

const injectingMeetTabs = new Map<number, Promise<boolean>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureMeetContentScript(tabId: number): Promise<boolean> {
  const existing = injectingMeetTabs.get(tabId);
  if (existing) return existing;

  const files = chrome.runtime.getManifest().content_scripts?.[0]?.js ?? [];
  if (files.length === 0) return false;

  const task = (async () => {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files,
      });
      return true;
    } catch {
      return false;
    } finally {
      injectingMeetTabs.delete(tabId);
    }
  })();

  injectingMeetTabs.set(tabId, task);
  return task;
}

async function sendToMeetTab<T = unknown>(
  tabId: number,
  message: BackgroundToContentMessage,
): Promise<T | null> {
  try {
    return (await chrome.tabs.sendMessage(tabId, message)) as T;
  } catch {
    // Meet tab was likely already open before extension load/reload; inject content script dynamically.
    const injected = await ensureMeetContentScript(tabId);
    if (!injected) return null;

    // CRXJS loads content scripts via an async dynamic import() loader stub, so retry briefly
    // until the module finishes initializing and registers chrome.runtime.onMessage.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        return (await chrome.tabs.sendMessage(tabId, message)) as T;
      } catch {
        await sleep(100);
      }
    }
    return null;
  }
}

async function syncActiveTabMeetPreview(tab?: chrome.tabs.Tab): Promise<boolean> {
  const activeTab = tab ?? (await queryFocusedActiveTab());
  const onMeet = isMeetUrl(activeTab?.url);
  const current = await getSessionState();

  broadcastToSidePanel({ type: 'MEET_TAB_STATUS', isOnMeetTab: onMeet });

  if (current.state === 'idle') {
    if (onMeet && activeTab?.id !== undefined) {
      const response = await sendToMeetTab<ContentSpeakerSnapshotResponse>(activeTab.id, {
        type: 'CONTENT_REQUEST_SPEAKER_SNAPSHOT',
      });
      if (response?.ok) {
        const speakers = response.speakers ?? [];
        const mutedSpeakers = response.mutedSpeakers ?? [];
        const detectedSpeakers = mergeSpeakerNames(
          response.participants,
          speakers,
          response.localUserName ? [response.localUserName] : [],
        );
        await setSessionState({
          activeSpeakers: speakers,
          detectedSpeakers,
          mutedSpeakers,
          isOverlap: Boolean(response.isOverlap),
          ...(response.localUserName ? { localUserName: response.localUserName } : {}),
          ...(response.localUserMuted !== undefined
            ? { localUserMuted: response.localUserMuted }
            : {}),
        });
        broadcastToSidePanel({
          type: 'ACTIVE_SPEAKERS_LIVE',
          speakers,
          isOverlap: Boolean(response.isOverlap),
          localUserName: response.localUserName,
          localUserMuted: response.localUserMuted,
          participants: detectedSpeakers,
          mutedSpeakers,
        });
      }
    } else {
      await setSessionState({
        activeSpeakers: [],
        detectedSpeakers: [],
        mutedSpeakers: [],
        isOverlap: false,
      });
      broadcastToSidePanel({
        type: 'ACTIVE_SPEAKERS_LIVE',
        speakers: [],
        isOverlap: false,
        participants: [],
        mutedSpeakers: [],
      });
    }
  }

  return onMeet;
}

chrome.tabs.onActivated.addListener(({ tabId }) => {
  void (async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      await syncActiveTabMeetPreview(tab);
    } catch {
      // Ignore closed/inaccessible tabs
    }
  })();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab.active) return;
  if (changeInfo.status === 'complete' || changeInfo.url !== undefined) {
    void syncActiveTabMeetPreview(tab);
  }
});

async function updateActionBadge(state: RecordingState): Promise<void> {
  if (state === 'recording') {
    await chrome.action.setBadgeText({ text: 'REC' });
    await chrome.action.setBadgeBackgroundColor({ color: '#D93025' });
  } else if (state === 'finalizing' || state === 'starting' || state === 'stopping') {
    await chrome.action.setBadgeText({ text: '...' });
    await chrome.action.setBadgeBackgroundColor({ color: '#0B57D0' });
  } else {
    await chrome.action.setBadgeText({ text: '' });
  }
}

function getTabMediaStreamId(targetTabId: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!streamId) {
        reject(new Error('Chrome did not return a tab capture stream ID.'));
        return;
      }
      resolve(streamId);
    });
  });
}

function getDesktopTabStreamId(targetTab: chrome.tabs.Tab): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    chrome.desktopCapture.chooseDesktopMedia(['tab', 'audio'], targetTab, (streamId, options) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!streamId) {
        reject(new Error('Tab audio selection was cancelled.'));
        return;
      }
      if (options && options.canRequestAudioTrack === false) {
        reject(
          new Error(
            'Audio sharing was not enabled. Select your Google Meet tab and keep "Also share tab audio" checked.',
          ),
        );
        return;
      }
      resolve(streamId);
    });
  });
}

async function acquireMeetStreamId(
  activeTab: chrome.tabs.Tab & { id: number },
): Promise<{ streamId: string; mediaSource: 'tab' | 'desktop' }> {
  try {
    const streamId = await getTabMediaStreamId(activeTab.id);
    return { streamId, mediaSource: 'tab' };
  } catch (tabCaptureErr) {
    const msg = tabCaptureErr instanceof Error ? tabCaptureErr.message : String(tabCaptureErr);
    // If activeTab was not freshly invoked on this Meet URL (e.g. Side Panel was already open
    // or user navigated from lobby into the meeting room), fall back seamlessly to tab picker.
    if (
      msg.includes('has not been invoked') ||
      msg.includes('activeTab') ||
      msg.includes('permission')
    ) {
      const streamId = await getDesktopTabStreamId(activeTab);
      return { streamId, mediaSource: 'desktop' };
    }
    throw tabCaptureErr;
  }
}

async function sendToOffscreen<T = { ok?: boolean; error?: string }>(
  message: BackgroundToOffscreenMessage,
  timeoutMs = 12_000,
): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const response = await new Promise<T>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Offscreen audio capture timed out while starting.')),
          timeoutMs,
        );
        chrome.runtime.sendMessage(message).then(
          (res) => {
            clearTimeout(timer);
            resolve(res as T);
          },
          (err) => {
            clearTimeout(timer);
            reject(err);
          },
        );
      });
      return response;
    } catch (error) {
      lastError = error;
      const errMsg = error instanceof Error ? error.message : String(error);
      if (errMsg.includes('Receiving end does not exist') && attempt < 5) {
        await sleep(100);
        continue;
      }
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Offscreen document unreachable.');
}

async function handleStartRecording(
  sessionId: string,
  apiBaseUrl: string,
  localSpeakerName: string,
  noiseReductionEnabled?: boolean,
): Promise<StartRecordingResponse> {
  const current = await getSessionState();
  if (current.state !== 'idle') {
    // Auto-recover if a previous start attempt was interrupted before offscreen capture ran
    if (current.state === 'starting' && !(await hasOffscreenDocument())) {
      await setSessionState({ state: 'idle', finalizationStage: null });
    } else {
      return {
        ok: false,
        code: 'ALREADY_ACTIVE',
        error: `Recording is already ${current.state}.`,
      };
    }
  }

  await setSessionState({ state: 'starting', finalizationStage: null });
  await updateActionBadge('starting');
  broadcastToSidePanel({
    type: 'RECORDING_STATE_CHANGED',
    state: 'starting',
    finalizationStage: null,
    sessionId,
    startedAtMs: null,
    micEnabled: false,
  });

  try {
    const activeTab = await queryFocusedActiveTab();
    if (!activeTab?.id) {
      await setSessionState({ state: 'idle', finalizationStage: null });
      await updateActionBadge('idle');
      broadcastToSidePanel({
        type: 'RECORDING_STATE_CHANGED',
        state: 'idle',
        finalizationStage: null,
        sessionId: null,
        startedAtMs: null,
        micEnabled: false,
      });
      return {
        ok: false,
        code: 'NO_ACTIVE_TAB',
        error: 'No active browser tab found. Open a Google Meet call first.',
      };
    }

    const tabUrl = activeTab.url ?? '';
    if (!tabUrl.startsWith('https://meet.google.com/')) {
      await setSessionState({ state: 'idle', finalizationStage: null });
      await updateActionBadge('idle');
      broadcastToSidePanel({
        type: 'RECORDING_STATE_CHANGED',
        state: 'idle',
        finalizationStage: null,
        sessionId: null,
        startedAtMs: null,
        micEnabled: false,
      });
      return {
        ok: false,
        code: 'NOT_MEET_TAB',
        error:
          'Active tab is not Google Meet. Switch to meet.google.com or use Upload Demo Audio.',
      };
    }

    const { streamId, mediaSource } = await acquireMeetStreamId(
      activeTab as chrome.tabs.Tab & { id: number },
    );

    await ensureOffscreenDocument();

    const startedAtMs = Date.now();
    // Query a fresh speaker/mute snapshot right before starting capture so initial mute state is never stale
    const freshSnapshot = await sendToMeetTab<ContentSpeakerSnapshotResponse>(activeTab.id, {
      type: 'CONTENT_REQUEST_SPEAKER_SNAPSHOT',
    });
    const initialLocalUserMuted =
      freshSnapshot?.localUserMuted ?? (await getSessionState()).localUserMuted;
    const initialMutedSpeakers = freshSnapshot?.mutedSpeakers ?? [];
    const initialSpeakers = freshSnapshot?.speakers ?? [];
    const initialParticipants = mergeSpeakerNames(
      freshSnapshot?.participants,
      initialSpeakers,
      freshSnapshot?.localUserName ? [freshSnapshot.localUserName] : [],
    );

    const effectiveNoiseReduction =
      noiseReductionEnabled ?? (await getSessionState()).noiseReductionEnabled;

    await setSessionState({
      state: 'recording',
      finalizationStage: null,
      sessionId,
      apiBaseUrl,
      targetTabId: activeTab.id,
      startedAtMs,
      micEnabled: true,
      localUserMuted: initialLocalUserMuted,
      ...(freshSnapshot?.localUserName ? { localUserName: freshSnapshot.localUserName } : {}),
      noiseReductionEnabled: effectiveNoiseReduction,
      activeSpeakers: initialSpeakers,
      detectedSpeakers: initialParticipants,
      mutedSpeakers: initialMutedSpeakers,
      isOverlap: Boolean(freshSnapshot?.isOverlap),
      captionState: 'idle',
    });

    broadcastToSidePanel({
      type: 'ACTIVE_SPEAKERS_LIVE',
      speakers: initialSpeakers,
      isOverlap: Boolean(freshSnapshot?.isOverlap),
      localUserName: freshSnapshot?.localUserName,
      localUserMuted: initialLocalUserMuted,
      participants: initialParticipants,
      mutedSpeakers: initialMutedSpeakers,
    });

    await sendToMeetTab(activeTab.id, {
      type: 'CONTENT_START_OBSERVING',
      sessionId,
      startedAtMs,
    });

    const offscreenMsg: BackgroundToOffscreenMessage = {
      type: 'OFFSCREEN_START_CAPTURE',
      streamId,
      mediaSource,
      sessionId,
      apiBaseUrl,
      localSpeakerName,
      startedAtMs,
      localUserMuted: initialLocalUserMuted,
      noiseReductionEnabled: effectiveNoiseReduction,
    };
    const offscreenResp = await sendToOffscreen<{ ok?: boolean; error?: string }>(offscreenMsg);
    if (offscreenResp && offscreenResp.ok === false) {
      throw new Error(offscreenResp.error ?? 'Offscreen audio capture failed.');
    }

    await updateActionBadge('recording');
    broadcastToSidePanel({
      type: 'RECORDING_STATE_CHANGED',
      state: 'recording',
      finalizationStage: null,
      sessionId,
      startedAtMs,
      micEnabled: true,
    });

    return { ok: true, micEnabled: true, startedAtMs };
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unable to start tab audio capture.';
    await closeOffscreenDocumentIfOpen();
    await setSessionState({
      state: 'idle',
      finalizationStage: null,
      sessionId: null,
      targetTabId: null,
      startedAtMs: null,
      micEnabled: false,
      activeSpeakers: [],
      detectedSpeakers: [],
      isOverlap: false,
    });
    await updateActionBadge('idle');
    broadcastToSidePanel({
      type: 'RECORDING_STATE_CHANGED',
      state: 'idle',
      finalizationStage: null,
      sessionId: null,
      startedAtMs: null,
      micEnabled: false,
    });
    return {
      ok: false,
      code: 'CAPTURE_START_FAILED',
      error: message,
    };
  }
}

async function handleStopRecording(
  sessionId: string,
  apiBaseUrl: string,
  outputLanguage: InsightLanguage,
): Promise<StopRecordingResponse> {
  const current = await getSessionState();
  if (current.state === 'idle' || current.state === 'stopping' || current.state === 'finalizing') {
    return { ok: true };
  }

  await setSessionState({ state: 'stopping', finalizationStage: 'stopping_audio' });
  await updateActionBadge('stopping');
  broadcastToSidePanel({
    type: 'RECORDING_STATE_CHANGED',
    state: 'stopping',
    finalizationStage: 'stopping_audio',
    sessionId: current.sessionId,
    startedAtMs: current.startedAtMs,
    micEnabled: current.micEnabled,
  });

  if (current.targetTabId !== null) {
    await sendToMeetTab(current.targetTabId, { type: 'CONTENT_STOP_OBSERVING' });
  }

  try {
    if (await hasOffscreenDocument()) {
      const stopMsg: BackgroundToOffscreenMessage = {
        type: 'OFFSCREEN_STOP_CAPTURE',
        sessionId: sessionId || current.sessionId || '',
        apiBaseUrl: apiBaseUrl || current.apiBaseUrl,
        outputLanguage,
      };
      await chrome.runtime.sendMessage(stopMsg);
    } else {
      await resetToIdle();
    }
    return { ok: true };
  } catch (error) {
    await resetToIdle();
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Failed to stop recording cleanly.',
    };
  }
}

async function resetToIdle(): Promise<void> {
  await closeOffscreenDocumentIfOpen();
  await setSessionState({
    state: 'idle',
    finalizationStage: null,
    sessionId: null,
    targetTabId: null,
    startedAtMs: null,
    micEnabled: false,
    activeSpeakers: [],
    isOverlap: false,
    captionState: 'idle',
  });
  await updateActionBadge('idle');
  broadcastToSidePanel({
    type: 'RECORDING_STATE_CHANGED',
    state: 'idle',
    finalizationStage: null,
    sessionId: null,
    startedAtMs: null,
    micEnabled: false,
  });
  await syncActiveTabMeetPreview();
}

async function forwardSpeakerEventsBatch(
  sessionId: string,
  intervals: Array<{
    start_sec: number;
    end_sec: number;
    speakers: string[];
    is_overlap: boolean;
  }>,
  localUserName?: string,
  participants?: string[],
): Promise<void> {
  const current = await getSessionState();
  const hasMetadata = Boolean(localUserName || (participants && participants.length > 0));
  if (!current.apiBaseUrl || !sessionId || (intervals.length === 0 && !hasMetadata)) return;

  try {
    await fetch(`${current.apiBaseUrl}/api/sessions/${sessionId}/speaker-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intervals,
        local_speaker_name: localUserName ?? current.localUserName,
        participants: participants ?? [],
      }),
    });
  } catch {
    // Backend may be temporarily unreachable; keep capturing
  }
}

chrome.runtime.onMessage.addListener(
  (message: ExtensionMessage, _sender, sendResponse) => {
    if (!message || typeof message !== 'object' || !('type' in message)) {
      return;
    }

    switch (message.type) {
      case 'START_RECORDING': {
        void (async () => {
          const result = await handleStartRecording(
            message.sessionId,
            message.apiBaseUrl,
            message.localSpeakerName,
            message.noiseReductionEnabled,
          );
          sendResponse(result);
        })();
        return true;
      }

      case 'SET_NOISE_REDUCTION': {
        void (async () => {
          await setSessionState({ noiseReductionEnabled: message.enabled });
          if (await hasOffscreenDocument()) {
            const nrMsg: BackgroundToOffscreenMessage = {
              type: 'OFFSCREEN_SET_NOISE_REDUCTION',
              enabled: message.enabled,
            };
            void chrome.runtime.sendMessage(nrMsg).catch(() => {});
          }
          sendResponse({ ok: true });
        })();
        return true;
      }

      case 'STOP_RECORDING': {
        void (async () => {
          const result = await handleStopRecording(
            message.sessionId,
            message.apiBaseUrl,
            message.outputLanguage,
          );
          sendResponse(result);
        })();
        return true;
      }

      case 'GET_RECORDING_STATUS': {
        void (async () => {
          const isOnMeetTab = await syncActiveTabMeetPreview();
          const current = await getSessionState();
          const snapshot: RecordingStatusSnapshot = {
            state: current.state,
            finalizationStage: current.finalizationStage,
            sessionId: current.sessionId,
            startedAtMs: current.startedAtMs,
            micEnabled: current.micEnabled,
            activeSpeakers: current.activeSpeakers,
            detectedSpeakers: current.detectedSpeakers,
            mutedSpeakers: current.mutedSpeakers,
            isOverlap: current.isOverlap,
            localUserName: current.localUserName,
            localUserMuted: current.localUserMuted,
            isOnMeetTab,
            captionState: current.captionState,
            noiseReductionEnabled: current.noiseReductionEnabled,
          };
          sendResponse(snapshot);
        })();
        return true;
      }

      case 'SPEAKER_EVENTS_BATCH': {
        void (async () => {
          const current = await getSessionState();
          const detectedSpeakers = mergeSpeakerNames(
            current.detectedSpeakers,
            message.participants,
            message.localUserName ? [message.localUserName] : [],
          );
          await setSessionState({
            detectedSpeakers,
            ...(message.localUserName ? { localUserName: message.localUserName } : {}),
          });
          await forwardSpeakerEventsBatch(
            message.sessionId,
            message.intervals,
            message.localUserName,
            message.participants,
          );
        })();
        return;
      }

      case 'ACTIVE_SPEAKERS_LIVE': {
        void (async () => {
          const current = await getSessionState();
          const senderTab = _sender.tab;

          // While recording, only track the recorded Meet tab; while idle, only track active Meet tab
          if (current.state === 'recording') {
            if (current.targetTabId !== null && senderTab?.id !== undefined && senderTab.id !== current.targetTabId) {
              return;
            }
          } else if (senderTab && !senderTab.active) {
            return;
          }

          const detectedSpeakers =
            current.state === 'recording'
              ? mergeSpeakerNames(
                  current.detectedSpeakers,
                  message.participants,
                  message.speakers,
                  message.localUserName ? [message.localUserName] : [],
                )
              : mergeSpeakerNames(
                  message.participants,
                  message.speakers,
                  message.localUserName ? [message.localUserName] : [],
                );

          const mutedSpeakers = message.mutedSpeakers ?? current.mutedSpeakers;
          await setSessionState({
            activeSpeakers: message.speakers,
            detectedSpeakers,
            mutedSpeakers,
            isOverlap: message.isOverlap,
            ...(message.localUserName ? { localUserName: message.localUserName } : {}),
            ...(message.localUserMuted !== undefined
              ? { localUserMuted: message.localUserMuted }
              : {}),
          });

          // Always keep offscreen local microphone mute gate synced with Google Meet mute state
          if (
            current.state === 'recording' &&
            message.localUserMuted !== undefined &&
            (await hasOffscreenDocument())
          ) {
            const muteMsg: BackgroundToOffscreenMessage = {
              type: 'OFFSCREEN_SET_LOCAL_MIC_MUTED',
              muted: message.localUserMuted,
            };
            void chrome.runtime.sendMessage(muteMsg).catch(() => {});
          }

          broadcastToSidePanel({ type: 'MEET_TAB_STATUS', isOnMeetTab: true });
          broadcastToSidePanel({
            type: 'ACTIVE_SPEAKERS_LIVE',
            speakers: message.speakers,
            isOverlap: message.isOverlap,
            localUserName: message.localUserName,
            localUserMuted: message.localUserMuted,
            participants: detectedSpeakers,
            mutedSpeakers,
          });
        })();
        return;
      }

      case 'MIC_PERMISSION_GRANTED': {
        broadcastToSidePanel({ type: 'MIC_PERMISSION_GRANTED' });
        return;
      }

      case 'OFFSCREEN_CAPTURE_READY': {
        void (async () => {
          const current = await getSessionState();
          const nextState: RecordingState =
            current.state === 'starting' || current.state === 'recording'
              ? 'recording'
              : current.state;
          const next = await setSessionState({
            state: nextState,
            finalizationStage: nextState === 'recording' ? null : current.finalizationStage,
            micEnabled: message.micEnabled,
          });
          // Re-assert latest Google Meet mute state once offscreen capture finishes initializing
          const muteMsg: BackgroundToOffscreenMessage = {
            type: 'OFFSCREEN_SET_LOCAL_MIC_MUTED',
            muted: next.localUserMuted,
          };
          void chrome.runtime.sendMessage(muteMsg).catch(() => {});
          broadcastToSidePanel({
            type: 'RECORDING_STATE_CHANGED',
            state: next.state,
            finalizationStage: next.finalizationStage,
            sessionId: next.sessionId,
            startedAtMs: next.startedAtMs,
            micEnabled: message.micEnabled,
            warning: message.warning,
          });
        })();
        return;
      }

      case 'CAPTION_UPDATE': {
        // Captions are display-only here: the backend persists final captions itself.
        broadcastToSidePanel({
          type: 'CAPTION_UPDATE',
          sessionId: message.sessionId,
          caption: message.caption,
        });
        return;
      }

      case 'CAPTION_STATUS': {
        void (async () => {
          await setSessionState({ captionState: message.state });
          broadcastToSidePanel({
            type: 'CAPTION_STATUS',
            sessionId: message.sessionId,
            state: message.state,
          });
        })();
        return;
      }

      case 'FINALIZATION_PROGRESS': {
        void (async () => {
          const nextState: RecordingState =
            message.stage === 'generating_report' ? 'finalizing' : 'stopping';
          const next = await setSessionState({
            state: nextState,
            finalizationStage: message.stage,
          });
          await updateActionBadge(nextState);
          broadcastToSidePanel({
            type: 'RECORDING_STATE_CHANGED',
            state: next.state,
            finalizationStage: next.finalizationStage,
            sessionId: next.sessionId,
            startedAtMs: next.startedAtMs,
            micEnabled: next.micEnabled,
          });
          broadcastToSidePanel({
            type: 'FINALIZATION_PROGRESS',
            sessionId: message.sessionId,
            stage: message.stage,
            detail: message.detail,
          });
        })();
        return;
      }

      case 'FINALIZATION_COMPLETE': {
        void (async () => {
          broadcastToSidePanel({
            type: 'FINALIZATION_COMPLETE',
            sessionId: message.sessionId,
            report: message.report,
          });
          await resetToIdle();
        })();
        return;
      }

      case 'EXTENSION_WARNING': {
        broadcastToSidePanel({
          type: 'EXTENSION_WARNING',
          code: message.code,
          message: message.message,
        });
        return;
      }

      case 'EXTENSION_ERROR': {
        void (async () => {
          broadcastToSidePanel({
            type: 'EXTENSION_ERROR',
            code: message.code,
            message: message.message,
            recoverable: message.recoverable,
          });
          if (!message.recoverable) {
            await resetToIdle();
          }
        })();
        return;
      }

      default:
        return;
    }
  },
);
