import { useCallback, useEffect, useRef, useState } from 'react';
import type { FacilitatorPulse, InsightLanguage, RecordingState } from '../../shared/messages';
import { DEFAULT_API_BASE_URL, requestFacilitatorPulse } from '../api/client';
import type { ShowSnackbarFn } from './useSnackbar';

const PULSE_AUTO_REFRESH_MS = 60_000;

interface UseFacilitatorPulseParams {
  sessionId: string | null;
  recordingState: RecordingState;
  transcriptRevision: number;
  insightLanguage: InsightLanguage;
  onPulseReceived: (pulse: FacilitatorPulse, timestampMs: number) => void;
  showSnackbar: ShowSnackbarFn;
}

export function useFacilitatorPulse({
  sessionId,
  recordingState,
  transcriptRevision,
  insightLanguage,
  onPulseReceived,
  showSnackbar,
}: UseFacilitatorPulseParams) {
  const [isRefreshingPulse, setIsRefreshingPulse] = useState(false);
  const [nextPulseAtMs, setNextPulseAtMs] = useState<number | null>(null);

  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const recordingStateRef = useRef(recordingState);
  recordingStateRef.current = recordingState;
  const transcriptRevisionRef = useRef(transcriptRevision);
  transcriptRevisionRef.current = transcriptRevision;
  const insightLanguageRef = useRef(insightLanguage);
  insightLanguageRef.current = insightLanguage;
  const isRefreshingRef = useRef(isRefreshingPulse);
  isRefreshingRef.current = isRefreshingPulse;
  const lastPulsedRevisionRef = useRef(0);
  const onPulseReceivedRef = useRef(onPulseReceived);
  onPulseReceivedRef.current = onPulseReceived;

  const resetPulseTracking = useCallback(() => {
    lastPulsedRevisionRef.current = 0;
  }, []);

  const refreshPulse = useCallback(
    async (silent = false) => {
      const activeSessionId = sessionIdRef.current;
      const revision = transcriptRevisionRef.current;
      if (!activeSessionId || revision === 0 || isRefreshingRef.current) return;

      const lang = insightLanguageRef.current;
      isRefreshingRef.current = true;
      setIsRefreshingPulse(true);
      try {
        const nextPulse = await requestFacilitatorPulse(
          activeSessionId,
          lang,
          DEFAULT_API_BASE_URL,
        );
        const now = Date.now();
        onPulseReceivedRef.current(nextPulse, now);
        lastPulsedRevisionRef.current = revision;
        if (recordingStateRef.current === 'recording') {
          setNextPulseAtMs(now + PULSE_AUTO_REFRESH_MS);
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
        isRefreshingRef.current = false;
        setIsRefreshingPulse(false);
      }
    },
    [showSnackbar],
  );

  // Schedule stable 60s pulse timer without resetting on incoming segments or ticking every 1s in App
  useEffect(() => {
    if (recordingState !== 'recording' || !sessionId) {
      setNextPulseAtMs(null);
      return;
    }

    setNextPulseAtMs(Date.now() + PULSE_AUTO_REFRESH_MS);

    const timer = window.setInterval(() => {
      setNextPulseAtMs(Date.now() + PULSE_AUTO_REFRESH_MS);
      if (
        transcriptRevisionRef.current > 0 &&
        transcriptRevisionRef.current !== lastPulsedRevisionRef.current &&
        !isRefreshingRef.current
      ) {
        void refreshPulse(true);
      }
    }, PULSE_AUTO_REFRESH_MS);

    return () => window.clearInterval(timer);
  }, [recordingState, refreshPulse, sessionId]);

  // Allow the next 60s pulse or manual refresh to regenerate when language changes
  useEffect(() => {
    lastPulsedRevisionRef.current = -1;
  }, [insightLanguage]);

  return {
    isRefreshingPulse,
    nextPulseAtMs,
    refreshPulse,
    resetPulseTracking,
  };
}
