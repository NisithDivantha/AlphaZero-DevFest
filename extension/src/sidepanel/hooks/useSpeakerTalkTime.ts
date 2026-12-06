import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RecordingState, TranscriptSegment } from '../../shared/messages';
import { estimateTranscriptTalkTime } from '../utils/speakerUtils';

export function useSpeakerTalkTime(
  recordingState: RecordingState,
  effectiveActiveSpeakers: string[],
  segments: TranscriptSegment[],
) {
  const [liveTalkTimeBySpeaker, setLiveTalkTimeBySpeaker] = useState<Record<string, number>>({});
  const liveTalkTimeRef = useRef<Record<string, number>>({});
  const activeSpeakersRef = useRef<string[]>(effectiveActiveSpeakers);
  activeSpeakersRef.current = effectiveActiveSpeakers;

  const resetTalkTime = useCallback(() => {
    liveTalkTimeRef.current = {};
    setLiveTalkTimeBySpeaker({});
  }, []);

  useEffect(() => {
    if (recordingState !== 'recording') return;

    let lastTickMs = Date.now();
    let ticksSinceFlush = 0;

    const timer = window.setInterval(() => {
      const now = Date.now();
      const dtSec = Math.min(1, Math.max(0, (now - lastTickMs) / 1000));
      lastTickMs = now;

      const speakersNow = activeSpeakersRef.current;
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

  const speakerTalkTimeSec = useMemo(() => {
    const totals: Record<string, number> = { ...liveTalkTimeBySpeaker };

    if (segments.length > 0) {
      const estimated = estimateTranscriptTalkTime(segments);
      for (const [key, estSec] of Object.entries(estimated)) {
        if ((totals[key] ?? 0) < 0.5) {
          totals[key] = estSec;
        }
      }
    }

    return totals;
  }, [liveTalkTimeBySpeaker, segments]);

  return { speakerTalkTimeSec, resetTalkTime };
}
