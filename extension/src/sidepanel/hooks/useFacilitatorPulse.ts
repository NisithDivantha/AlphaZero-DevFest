import { useCallback, useEffect, useRef, useState } from 'react';
import type { FacilitatorPulse, InsightLanguage, RecordingState } from '../../shared/messages';
import { DEFAULT_API_BASE_URL, requestFacilitatorPulse } from '../api/client';
import type { ShowSnackbarFn } from './useSnackbar';

const PULSE_AUTO_REFRESH_MS = 60_000;

interface UseFacilitatorPulseParams {
  sessionId: string | null;
  recordingState: RecordingState;
  segmentsCount: number;
  insightLanguage: InsightLanguage;
  onPulseReceived: (pulse: FacilitatorPulse, timestampMs: number) => void;
  showSnackbar: ShowSnackbarFn;
}

export function useFacilitatorPulse({
  sessionId,
  recordingState,
  segmentsCount,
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
  const segmentsCountRef = useRef(segmentsCount);
  segmentsCountRef.current = segmentsCount;
  const insightLanguageRef = useRef(insightLanguage);
  insightLanguageRef.current = insightLanguage;
  const isRefreshingRef = useRef(isRefreshingPulse);
  isRefreshingRef.current = isRefreshingPulse;
  const lastPulsedSegmentCountRef = useRef(0);
  const onPulseReceivedRef = useRef(onPulseReceived);
  onPulseReceivedRef.current = onPulseReceived;

  const resetPulseTracking = useCallback(() => {
    lastPulsedSegmentCountRef.current = 0;
  }, []);

  const refreshPulse = useCallback(
    async (silent = false) => {
      const activeSessionId = sessionIdRef.current;
      const segCount = segmentsCountRef.current;
      if (!activeSessionId || segCount === 0 || isRefreshingRef.current) return;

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
        lastPulsedSegmentCountRef.current = segCount;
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
        segmentsCountRef.current > 0 &&
        segmentsCountRef.current !== lastPulsedSegmentCountRef.current &&
        !isRefreshingRef.current
      ) {
        void refreshPulse(true);
      }
    }, PULSE_AUTO_REFRESH_MS);

    return () => window.clearInterval(timer);
  }, [recordingState, refreshPulse, sessionId]);

  // Allow the next 60s pulse or manual refresh to regenerate when language changes
  useEffect(() => {
    lastPulsedSegmentCountRef.current = -1;
  }, [insightLanguage]);

  return {
    isRefreshingPulse,
    nextPulseAtMs,
    refreshPulse,
    resetPulseTracking,
  };
}
