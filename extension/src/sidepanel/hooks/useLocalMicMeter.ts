import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export type MicLevels = [number, number, number, number, number];
export type MicLevelsListener = (levels: MicLevels) => void;

export interface LocalMicMeterState {
  /** True when live microphone audio crosses the adaptive voice activity threshold. */
  isSpeaking: boolean;
  /** True when the live microphone stream is actively being monitored. */
  isActive: boolean;
  /** Subscribe directly to ~26 fps 5-band waveform levels without re-rendering parent trees. */
  subscribeLevels: (listener: MicLevelsListener) => () => void;
  /** Synchronously read the latest 5-band waveform levels. */
  getLevels: () => MicLevels;
}

const IDLE_LEVELS: MicLevels = [0, 0, 0, 0, 0];
const BASE_RMS_SPEECH_THRESHOLD = 0.022;
const MAX_ADAPTIVE_NOISE_FLOOR_RMS = 0.055;
const HOLD_MS = 450;
const FRAME_INTERVAL_MS = 38; // ~26 fps smooth waveform

/**
 * Lightweight read-only Web Audio microphone meter for live waveform feedback
 * and reliable local voice-activity detection while the user is unmuted in Meet.
 * Includes an 85 Hz high-pass filter and adaptive ambient noise-floor calibration
 * so steady background noise (fans, AC, room hum) does not trigger false speaking.
 *
 * Emits 26 fps bar levels via a direct subscriber channel so only the waveform
 * bars re-render at 26 fps while the parent component only updates on boolean
 * speaking/active transitions.
 */
export function useLocalMicMeter(
  enabled: boolean,
  noiseReductionEnabled = true,
): LocalMicMeterState {
  const [activity, setActivity] = useState({ isSpeaking: false, isActive: false });
  const latestLevelsRef = useRef<MicLevels>(IDLE_LEVELS);
  const listenersRef = useRef<Set<MicLevelsListener>>(new Set());

  const publishLevels = useCallback((next: MicLevels) => {
    latestLevelsRef.current = next;
    for (const listener of listenersRef.current) {
      listener(next);
    }
  }, []);

  const subscribeLevels = useCallback((listener: MicLevelsListener) => {
    listenersRef.current.add(listener);
    listener(latestLevelsRef.current);
    return () => {
      listenersRef.current.delete(listener);
    };
  }, []);

  const getLevels = useCallback(() => latestLevelsRef.current, []);

  useEffect(() => {
    if (!enabled) {
      publishLevels(IDLE_LEVELS);
      setActivity((prev) =>
        !prev.isSpeaking && !prev.isActive ? prev : { isSpeaking: false, isActive: false },
      );
      return;
    }

    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let rafId: number | null = null;
    let lastFrameMs = 0;
    let lastVoiceMs = 0;

    let noiseFloorRms = 0.008;
    let noiseFloorInitialized = false;
    const noiseFloorBands: MicLevels = [0, 0, 0, 0, 0];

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

        if (noiseReductionEnabled) {
          const highPass = ctx.createBiquadFilter();
          highPass.type = 'highpass';
          highPass.frequency.setValueAtTime(85, ctx.currentTime);
          highPass.Q.setValueAtTime(0.707, ctx.currentTime);
          source.connect(highPass);
          highPass.connect(analyser);
        } else {
          source.connect(analyser);
        }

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

          const bandAverages = bands.map(([start, end]) => {
            let sum = 0;
            let count = 0;
            for (let b = start; b < Math.min(end, freqData.length); b += 1) {
              sum += freqData[b];
              count += 1;
            }
            return count > 0 ? sum / count / 255 : 0;
          }) as MicLevels;

          // Adapt ambient noise floor smoothly during non-speech frames
          if (noiseReductionEnabled) {
            if (!noiseFloorInitialized) {
              noiseFloorRms = Math.min(MAX_ADAPTIVE_NOISE_FLOOR_RMS, rms);
              for (let i = 0; i < 5; i += 1) {
                noiseFloorBands[i] = Math.min(0.28, bandAverages[i]);
              }
              noiseFloorInitialized = true;
            } else {
              const currentThresh = Math.max(
                BASE_RMS_SPEECH_THRESHOLD,
                noiseFloorRms * 2.35 + 0.008,
              );
              if (rms < currentThresh) {
                const alpha = rms < noiseFloorRms ? 0.14 : 0.04;
                noiseFloorRms = Math.min(
                  MAX_ADAPTIVE_NOISE_FLOOR_RMS,
                  noiseFloorRms * (1 - alpha) + rms * alpha,
                );
                for (let i = 0; i < 5; i += 1) {
                  const bandAlpha = bandAverages[i] < noiseFloorBands[i] ? 0.14 : 0.04;
                  noiseFloorBands[i] = Math.min(
                    0.28,
                    noiseFloorBands[i] * (1 - bandAlpha) + bandAverages[i] * bandAlpha,
                  );
                }
              }
            }
          }

          const effectiveRmsThreshold = noiseReductionEnabled
            ? Math.max(BASE_RMS_SPEECH_THRESHOLD, noiseFloorRms * 2.35 + 0.008)
            : BASE_RMS_SPEECH_THRESHOLD;
          const excessRms = noiseReductionEnabled ? Math.max(0, rms - noiseFloorRms * 1.15) : rms;

          const rawLevels = bandAverages.map((avg, idx) => {
            const cleanBand = noiseReductionEnabled
              ? Math.max(0, avg - noiseFloorBands[idx] * 1.15)
              : avg;
            const boosted = Math.min(1, cleanBand * 1.55 + excessRms * 1.65);
            return boosted < 0.05 ? 0 : Number(boosted.toFixed(2));
          }) as MicLevels;

          const shaped: MicLevels = [
            Number(Math.min(1, rawLevels[0] * 0.85).toFixed(2)),
            rawLevels[1],
            Number(Math.min(1, Math.max(rawLevels[2], excessRms * 4.2)).toFixed(2)),
            rawLevels[3],
            Number(Math.min(1, rawLevels[4] * 0.85).toFixed(2)),
          ];

          publishLevels(shaped);

          const peakBand = Math.max(...shaped);
          if (rms >= effectiveRmsThreshold || peakBand >= 0.26) {
            lastVoiceMs = now;
          }
          const speakingNow = now - lastVoiceMs <= HOLD_MS;

          setActivity((prev) =>
            prev.isSpeaking === speakingNow && prev.isActive
              ? prev
              : { isSpeaking: speakingNow, isActive: true },
          );
        };

        publishLevels(IDLE_LEVELS);
        setActivity({ isSpeaking: false, isActive: true });
        rafId = window.requestAnimationFrame(tick);
      } catch {
        if (!cancelled) {
          publishLevels(IDLE_LEVELS);
          setActivity({ isSpeaking: false, isActive: false });
        }
      }
    })();

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [enabled, noiseReductionEnabled, publishLevels]);

  return useMemo(
    () => ({
      isSpeaking: activity.isSpeaking,
      isActive: activity.isActive,
      subscribeLevels,
      getLevels,
    }),
    [activity.isActive, activity.isSpeaking, getLevels, subscribeLevels],
  );
}
