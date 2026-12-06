import { useEffect, useState } from 'react';

export interface LocalMicMeterState {
  /** Normalized 0..1 amplitude levels for 5 live waveform pill bars. */
  levels: [number, number, number, number, number];
  /** True when live microphone audio crosses the voice activity threshold. */
  isSpeaking: boolean;
  /** True when the live microphone stream is actively being monitored. */
  isActive: boolean;
}

const IDLE_LEVELS: [number, number, number, number, number] = [0, 0, 0, 0, 0];
const RMS_SPEECH_THRESHOLD = 0.022;
const HOLD_MS = 450;
const FRAME_INTERVAL_MS = 38; // ~26 fps smooth waveform

/**
 * Lightweight read-only Web Audio microphone meter for live waveform feedback
 * and reliable local voice-activity detection while the user is unmuted in Meet.
 * Never routes audio to audioContext.destination and immediately releases tracks when muted.
 */
export function useLocalMicMeter(enabled: boolean): LocalMicMeterState {
  const [state, setState] = useState<LocalMicMeterState>({
    levels: IDLE_LEVELS,
    isSpeaking: false,
    isActive: false,
  });

  useEffect(() => {
    if (!enabled) {
      setState({ levels: IDLE_LEVELS, isSpeaking: false, isActive: false });
      return;
    }

    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let rafId: number | null = null;
    let lastFrameMs = 0;
    let lastVoiceMs = 0;

    const cleanup = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        stream = null;
      }
      if (audioContext) {
        void audioContext.close().catch(() => {});
        audioContext = null;
      }
    };

    void (async () => {
      try {
        const micStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });

        if (cancelled) {
          for (const track of micStream.getTracks()) {
            track.stop();
          }
          return;
        }

        stream = micStream;
        const ctx = new AudioContext();
        audioContext = ctx;
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }

        const source = ctx.createMediaStreamSource(micStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.72;
        source.connect(analyser);

        const timeData = new Uint8Array(analyser.fftSize);
        const freqData = new Uint8Array(analyser.frequencyBinCount);

        const tick = (now: number) => {
          if (cancelled) return;
          rafId = window.requestAnimationFrame(tick);

          if (now - lastFrameMs < FRAME_INTERVAL_MS) return;
          lastFrameMs = now;

          analyser.getByteTimeDomainData(timeData);
          analyser.getByteFrequencyData(freqData);

          let sumSq = 0;
          for (let i = 0; i < timeData.length; i += 1) {
            const centered = (timeData[i] - 128) / 128;
            sumSq += centered * centered;
          }
          const rms = Math.sqrt(sumSq / timeData.length);

          // Sample 5 vocal-range frequency bands (~150 Hz - 3.2 kHz at 48 kHz / 128 FFT)
          const bands: [number, number][] = [
            [1, 3],
            [3, 6],
            [6, 10],
            [10, 15],
            [15, 22],
          ];

          const rawLevels = bands.map(([start, end]) => {
            let sum = 0;
            let count = 0;
            for (let b = start; b < Math.min(end, freqData.length); b += 1) {
              sum += freqData[b];
              count += 1;
            }
            const avg = count > 0 ? sum / count / 255 : 0;
            // Blend slight RMS lift so soft speech moves smoothly without noisy jitter
            const boosted = Math.min(1, avg * 1.45 + rms * 1.6);
            return boosted < 0.05 ? 0 : Number(boosted.toFixed(2));
          }) as [number, number, number, number, number];

          // Symmetrize visual energy slightly toward the center pill for natural voice feel
          const shaped: [number, number, number, number, number] = [
            Number(Math.min(1, rawLevels[0] * 0.85).toFixed(2)),
            rawLevels[1],
            Number(Math.min(1, Math.max(rawLevels[2], rms * 4.2)).toFixed(2)),
            rawLevels[3],
            Number(Math.min(1, rawLevels[4] * 0.85).toFixed(2)),
          ];

          const peakBand = Math.max(...shaped);
          if (rms >= RMS_SPEECH_THRESHOLD || peakBand >= 0.24) {
            lastVoiceMs = now;
          }
          const speakingNow = now - lastVoiceMs <= HOLD_MS;

          setState({
            levels: shaped,
            isSpeaking: speakingNow,
            isActive: true,
          });
        };

        setState({ levels: IDLE_LEVELS, isSpeaking: false, isActive: true });
        rafId = window.requestAnimationFrame(tick);
      } catch {
        if (!cancelled) {
          setState({ levels: IDLE_LEVELS, isSpeaking: false, isActive: false });
        }
      }
    })();

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [enabled]);

  return state;
}
