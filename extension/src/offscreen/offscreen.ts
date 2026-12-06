/**
 * Offscreen Dual-Stream Audio Capture & 15-Second Chunking Pipeline.
 *
 * Architectural invariants:
 * 1. NEVER mix local mic and remote Meet tab into a single mono stream.
 *    Each stream runs its own independent MediaRecorder loop ("local" and "remote").
 * 2. ALWAYS route the captured Google Meet tab stream to audioContext.destination
 *    so the user continues hearing the meeting normally.
 * 3. Slice standalone 15-second WebM/Opus chunks (each with a complete EBML header)
 *    for live transcription while simultaneously accumulating full recordings for
 *    post-meeting finalization via the Gemini File API.
 */

import type {
  BackgroundToOffscreenMessage,
  FinalMeetingReport,
  InsightLanguage,
  OffscreenToBackgroundMessage,
  TrackType,
  TranscriptSegment,
} from '../shared/messages';
import rnnoiseWorkletUrl from './rnnoiseWorklet?worker&url';

const CHUNK_DURATION_MS = 15_000;
const VAD_SPEECH_PROBABILITY_THRESHOLD = 0.45;
const VAD_MIN_DENOISED_RMS = 0.008;
const VAD_SLICE_HANGOVER_MS = 550;
const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
];

function selectSupportedMimeType(): string {
  for (const mime of PREFERRED_MIME_TYPES) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return 'audio/webm';
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(label)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function tryResumeAudioContext(ctx: AudioContext, timeoutMs = 800): Promise<boolean> {
  if (ctx.state === 'running') return true;
  try {
    await withTimeout(ctx.resume(), timeoutMs, 'AudioContext resume timed out');
  } catch {
    // Ignore timeout/autoplay suspension; caller checks ctx.state
  }
  return (ctx.state as AudioContextState) === 'running';
}

function sendToBackground(message: OffscreenToBackgroundMessage): void {
  void chrome.runtime.sendMessage(message).catch(() => {
    // Service worker may momentarily restart; ignore
  });
}

/**
 * Manages a single audio track ("local" or "remote") with:
 * - A 15-second stop/restart MediaRecorder so every uploaded chunk is a valid standalone WebM file.
 * - A continuous MediaRecorder on the same MediaStream to retain full-session audio for finalization.
 */
interface UploadStatsReporter {
  onUploadStart: () => void;
  onUploadComplete: (tokensUsed: number, serverTotalTokens?: number, serverClipsSent?: number) => void;
  onUploadEnd: () => void;
}

class IndependentTrackRecorder {
  public readonly track: TrackType;
  private readonly stream: MediaStream;
  private readonly sessionId: string;
  private readonly apiBaseUrl: string;
  private readonly startedAtMs: number;
  private readonly mimeType: string;
  private readonly statsReporter: UploadStatsReporter;

  private isRunning = false;
  private isMuted = false;
  private hadUnmutedAudioInSlice = true;
  private useVadGating = false;
  private hadSpeechInSlice = true;
  private lastSpeechDetectedAtMs = 0;
  private chunkRecorder: MediaRecorder | null = null;
  private chunkTimer: number | null = null;
  private fullRecorder: MediaRecorder | null = null;
  private fullBlobs: Blob[] = [];
  private inFlightUploads = new Set<Promise<void>>();

  constructor(params: {
    track: TrackType;
    stream: MediaStream;
    sessionId: string;
    apiBaseUrl: string;
    startedAtMs: number;
    initialMuted?: boolean;
    useVadGating?: boolean;
    statsReporter: UploadStatsReporter;
  }) {
    this.track = params.track;
    this.stream = params.stream;
    this.sessionId = params.sessionId;
    this.apiBaseUrl = params.apiBaseUrl;
    this.startedAtMs = params.startedAtMs;
    this.mimeType = selectSupportedMimeType();
    this.isMuted = Boolean(params.initialMuted);
    this.hadUnmutedAudioInSlice = !this.isMuted;
    this.useVadGating = Boolean(params.useVadGating) && this.track === 'local';
    this.hadSpeechInSlice = !this.useVadGating && !this.isMuted;
    this.statsReporter = params.statsReporter;
  }

  public setMuted(muted: boolean): void {
    this.isMuted = muted;
    if (!muted) {
      this.hadUnmutedAudioInSlice = true;
      if (!this.useVadGating) {
        this.hadSpeechInSlice = true;
      }
    }
  }

  public setVadGatingEnabled(enabled: boolean): void {
    this.useVadGating = enabled && this.track === 'local';
    if (!this.useVadGating && !this.isMuted) {
      this.hadSpeechInSlice = true;
    }
  }

  public reportSpeechActivity(vadScore: number, rms: number): void {
    if (this.isMuted) return;
    if (vadScore >= VAD_SPEECH_PROBABILITY_THRESHOLD && rms >= VAD_MIN_DENOISED_RMS) {
      this.hadSpeechInSlice = true;
      this.lastSpeechDetectedAtMs = Date.now();
    }
  }

  public start(): void {
    this.isRunning = true;
    this.fullBlobs = [];

    // Continuous recorder for clean full-session archive
    this.fullRecorder = new MediaRecorder(this.stream, { mimeType: this.mimeType });
    this.fullRecorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        this.fullBlobs.push(event.data);
      }
    };
    this.fullRecorder.start(5000);

    // Independent standalone 15-second chunk loop
    this.startNextChunkSlice();
  }

  private startNextChunkSlice(): void {
    if (!this.isRunning) return;

    const chunkStartSec = Math.max(
      0,
      Number(((Date.now() - this.startedAtMs) / 1000).toFixed(2)),
    );
    const sliceParts: Blob[] = [];
    this.hadUnmutedAudioInSlice = !this.isMuted;
    // Preserve speech across 15s slice boundary via short hangover window
    this.hadSpeechInSlice = this.useVadGating
      ? !this.isMuted && Date.now() - this.lastSpeechDetectedAtMs <= VAD_SLICE_HANGOVER_MS
      : !this.isMuted;

    const recorder = new MediaRecorder(this.stream, { mimeType: this.mimeType });
    this.chunkRecorder = recorder;

    recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        sliceParts.push(event.data);
      }
    };

    recorder.onstop = () => {
      const hasValidLocalAudio =
        this.hadUnmutedAudioInSlice && (!this.useVadGating || this.hadSpeechInSlice);
      const shouldUpload = this.track === 'remote' || hasValidLocalAudio;
      if (shouldUpload && sliceParts.length > 0) {
        const chunkBlob = new Blob(sliceParts, { type: this.mimeType });
        if (chunkBlob.size > 512) {
          const uploadPromise = this.uploadChunk(chunkBlob, chunkStartSec);
          this.inFlightUploads.add(uploadPromise);
          void uploadPromise.finally(() => {
            this.inFlightUploads.delete(uploadPromise);
          });
        }
      }

      if (this.isRunning) {
        this.startNextChunkSlice();
      }
    };

    recorder.start();
    this.chunkTimer = window.setTimeout(() => {
      if (recorder.state === 'recording') {
        recorder.stop();
      }
    }, CHUNK_DURATION_MS);
  }

  private async uploadChunk(blob: Blob, chunkStartSec: number): Promise<void> {
    const formData = new FormData();
    formData.append('audio', blob, `${this.track}-${Math.round(chunkStartSec)}.webm`);
    formData.append('track', this.track);
    formData.append('chunk_start_sec', String(chunkStartSec));

    this.statsReporter.onUploadStart();
    try {
      const response = await fetch(
        `${this.apiBaseUrl}/api/sessions/${this.sessionId}/transcribe-chunk`,
        {
          method: 'POST',
          body: formData,
        },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => response.statusText);
        sendToBackground({
          type: 'EXTENSION_WARNING',
          code: 'CHUNK_TRANSCRIBE_FAILED',
          message: `Chunk transcription warning (${response.status}): ${detail.slice(0, 140)}`,
        });
        return;
      }

      const payload = (await response.json()) as {
        segments?: TranscriptSegment[];
        tokens_used?: number;
        total_tokens_used?: number;
        clips_sent?: number;
      };
      this.statsReporter.onUploadComplete(
        payload.tokens_used ?? 0,
        payload.total_tokens_used,
        payload.clips_sent,
      );
      if (payload.segments && payload.segments.length > 0) {
        sendToBackground({
          type: 'TRANSCRIPT_SEGMENTS_RECEIVED',
          sessionId: this.sessionId,
          segments: payload.segments,
          track: this.track,
        });
      }
    } catch {
      sendToBackground({
        type: 'EXTENSION_WARNING',
        code: 'BACKEND_UNREACHABLE',
        message: 'Backend server unreachable at localhost:8000. Check that FastAPI is running.',
      });
    } finally {
      this.statsReporter.onUploadEnd();
    }
  }

  public async stopAndGetFullRecording(): Promise<Blob | null> {
    this.isRunning = false;

    if (this.chunkTimer !== null) {
      window.clearTimeout(this.chunkTimer);
      this.chunkTimer = null;
    }

    const stopPromises: Promise<void>[] = [];

    if (this.chunkRecorder && this.chunkRecorder.state !== 'inactive') {
      const activeChunk = this.chunkRecorder;
      stopPromises.push(
        new Promise<void>((resolve) => {
          activeChunk.addEventListener('stop', () => resolve(), { once: true });
          activeChunk.stop();
        }),
      );
    }

    if (this.fullRecorder && this.fullRecorder.state !== 'inactive') {
      const activeFull = this.fullRecorder;
      stopPromises.push(
        new Promise<void>((resolve) => {
          activeFull.addEventListener('stop', () => resolve(), { once: true });
          activeFull.stop();
        }),
      );
    }

    await Promise.all(stopPromises);

    // Wait briefly for in-flight chunk uploads before finalization
    if (this.inFlightUploads.size > 0) {
      await Promise.race([
        Promise.allSettled(Array.from(this.inFlightUploads)),
        new Promise<void>((resolve) => window.setTimeout(resolve, 4000)),
      ]);
    }

    for (const mediaTrack of this.stream.getTracks()) {
      mediaTrack.stop();
    }

    if (this.fullBlobs.length === 0) return null;
    return new Blob(this.fullBlobs, { type: this.mimeType });
  }
}

class DualStreamAudioController {
  private audioContext: AudioContext | null = null;
  private localAudioContext: AudioContext | null = null;
  private localHighPassFilter: BiquadFilterNode | null = null;
  private rnnoiseNode: AudioWorkletNode | null = null;
  private localGainNode: GainNode | null = null;
  private remoteRecorder: IndependentTrackRecorder | null = null;
  private localRecorder: IndependentTrackRecorder | null = null;
  private localStream: MediaStream | null = null;
  private localUserMuted = false;
  private noiseReductionEnabled = true;
  private rnnoiseReady = false;
  private isCapturing = false;
  private currentSessionId = '';
  private clipsSent = 0;
  private inFlightClips = 0;
  private totalTokensUsed = 0;

  private emitStats(): void {
    if (!this.currentSessionId) return;
    sendToBackground({
      type: 'TRANSCRIPTION_STATS_UPDATED',
      sessionId: this.currentSessionId,
      clipsSent: this.clipsSent,
      inFlightClips: this.inFlightClips,
      totalTokensUsed: this.totalTokensUsed,
    });
  }

  private createStatsReporter(): UploadStatsReporter {
    return {
      onUploadStart: () => {
        this.clipsSent += 1;
        this.inFlightClips += 1;
        this.emitStats();
      },
      onUploadComplete: (tokensUsed, serverTotalTokens, serverClipsSent) => {
        if (typeof serverTotalTokens === 'number' && serverTotalTokens >= this.totalTokensUsed) {
          this.totalTokensUsed = serverTotalTokens;
        } else {
          this.totalTokensUsed += Math.max(0, tokensUsed);
        }
        if (typeof serverClipsSent === 'number' && serverClipsSent > this.clipsSent) {
          this.clipsSent = serverClipsSent;
        }
        this.emitStats();
      },
      onUploadEnd: () => {
        this.inFlightClips = Math.max(0, this.inFlightClips - 1);
        this.emitStats();
      },
    };
  }

  public setLocalMicMuted(muted: boolean): void {
    this.localUserMuted = muted;
    if (this.localGainNode && this.localAudioContext) {
      this.localGainNode.gain.setValueAtTime(
        muted ? 0 : 1,
        this.localAudioContext.currentTime,
      );
    }
    if (this.localStream) {
      for (const track of this.localStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    }
    this.localRecorder?.setMuted(muted);
  }

  public setNoiseReductionEnabled(enabled: boolean): void {
    this.noiseReductionEnabled = enabled;
    if (this.localHighPassFilter && this.localAudioContext) {
      this.localHighPassFilter.frequency.setValueAtTime(
        enabled ? 85 : 10,
        this.localAudioContext.currentTime,
      );
    }
    if (this.rnnoiseNode) {
      this.rnnoiseNode.port.postMessage({ type: 'set_bypass', bypass: !enabled });
    }
    this.localRecorder?.setVadGatingEnabled(enabled && this.rnnoiseReady);
  }

  public async startCapture(params: {
    streamId: string;
    mediaSource: 'tab' | 'desktop';
    sessionId: string;
    apiBaseUrl: string;
    startedAtMs: number;
    localUserMuted?: boolean;
    noiseReductionEnabled?: boolean;
  }): Promise<void> {
    if (this.isCapturing) {
      await this.teardownStreamsOnly();
    }

    this.currentSessionId = params.sessionId;
    this.localUserMuted = Boolean(params.localUserMuted);
    this.noiseReductionEnabled = params.noiseReductionEnabled ?? true;
    this.rnnoiseReady = false;
    this.clipsSent = 0;
    this.inFlightClips = 0;
    this.totalTokensUsed = 0;
    const statsReporter = this.createStatsReporter();

    // 1. Capture Remote Google Meet Tab Audio via tabCapture or desktopCapture fallback
    let remoteStream: MediaStream;
    if (params.mediaSource === 'tab') {
      const tabConstraints = {
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: params.streamId,
          },
        },
        video: false,
      } as unknown as MediaStreamConstraints;

      remoteStream = await navigator.mediaDevices.getUserMedia(tabConstraints);

      // CRITICAL: Route tabCapture stream to audioContext.destination so the user keeps hearing the call!
      const audioContext = new AudioContext();
      const tabSource = audioContext.createMediaStreamSource(remoteStream);
      tabSource.connect(audioContext.destination);
      await tryResumeAudioContext(audioContext, 800);
      this.audioContext = audioContext;
    } else {
      const desktopConstraints = {
        audio: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: params.streamId,
          },
        },
        video: {
          mandatory: {
            chromeMediaSource: 'desktop',
            chromeMediaSourceId: params.streamId,
            maxWidth: 1,
            maxHeight: 1,
            maxFrameRate: 1,
          },
        },
      } as unknown as MediaStreamConstraints;

      const rawStream = await navigator.mediaDevices.getUserMedia(desktopConstraints);
      for (const videoTrack of rawStream.getVideoTracks()) {
        videoTrack.stop();
        rawStream.removeTrack(videoTrack);
      }
      const audioTracks = rawStream.getAudioTracks();
      if (audioTracks.length === 0) {
        throw new Error(
          'No tab audio track captured. Please select your Google Meet tab with "Also share tab audio" enabled.',
        );
      }
      remoteStream = new MediaStream(audioTracks);
    }

    // 3. Start independent remote MediaRecorder loop
    this.remoteRecorder = new IndependentTrackRecorder({
      track: 'remote',
      stream: remoteStream,
      sessionId: params.sessionId,
      apiBaseUrl: params.apiBaseUrl,
      startedAtMs: params.startedAtMs,
      statsReporter,
    });
    this.remoteRecorder.start();

    // 4. Capture Local User Microphone in a completely separate MediaStream (NEVER mixed to mono)
    let micEnabled = false;
    let micWarning: string | undefined;
    try {
      const localStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        video: false,
      });

      // Apply the latest mute & noise-reduction state (may have been updated while getUserMedia
      // was resolving). Route through an isolated 48 kHz local Web Audio graph:
      //   localSource -> highPassFilter (85 Hz) -> RNNoise AudioWorklet -> mute GainNode -> localDest
      // Completely isolated from the remote Meet tab stream (no mono mixing).
      const mutedNow = this.localUserMuted;
      const nrEnabledNow = this.noiseReductionEnabled;
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !mutedNow;
      }
      this.localStream = localStream;

      let recorderStream: MediaStream = localStream;
      let workletLoaded = false;

      let localAudioContext: AudioContext | null = null;
      try {
        localAudioContext = new AudioContext({ sampleRate: 48_000 });
      } catch {
        localAudioContext = new AudioContext();
      }

      const contextRunning = await tryResumeAudioContext(localAudioContext, 800);

      if (contextRunning) {
        const localSource = localAudioContext.createMediaStreamSource(localStream);

        const highPassFilter = localAudioContext.createBiquadFilter();
        highPassFilter.type = 'highpass';
        highPassFilter.frequency.setValueAtTime(
          nrEnabledNow ? 85 : 10,
          localAudioContext.currentTime,
        );
        highPassFilter.Q.setValueAtTime(0.707, localAudioContext.currentTime);

        const localGainNode = localAudioContext.createGain();
        localGainNode.gain.setValueAtTime(mutedNow ? 0 : 1, localAudioContext.currentTime);
        const localDest = localAudioContext.createMediaStreamDestination();

        localSource.connect(highPassFilter);

        try {
          const resolvedWorkletUrl =
            rnnoiseWorkletUrl.startsWith('http://') ||
            rnnoiseWorkletUrl.startsWith('https://') ||
            rnnoiseWorkletUrl.startsWith('chrome-extension://')
              ? rnnoiseWorkletUrl
              : chrome.runtime.getURL(rnnoiseWorkletUrl.replace(/^\//, ''));
          await withTimeout(
            localAudioContext.audioWorklet.addModule(resolvedWorkletUrl),
            2500,
            'RNNoise AudioWorklet load timed out',
          );
          const rnnoiseNode = new AudioWorkletNode(localAudioContext, 'rnnoise-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            processorOptions: {
              bypass: !nrEnabledNow,
            },
          });

          rnnoiseNode.port.onmessage = (
            event: MessageEvent<
              | { type: 'ready'; ok: boolean; error?: string }
              | { type: 'vad'; vad: number; rms: number }
            >,
          ) => {
            const msg = event.data;
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'ready') {
              this.rnnoiseReady = Boolean(msg.ok);
              this.localRecorder?.setVadGatingEnabled(
                this.noiseReductionEnabled && this.rnnoiseReady,
              );
            } else if (msg.type === 'vad') {
              this.localRecorder?.reportSpeechActivity(msg.vad, msg.rms);
            }
          };

          highPassFilter.connect(rnnoiseNode);
          rnnoiseNode.connect(localGainNode);
          this.rnnoiseNode = rnnoiseNode;
          this.rnnoiseReady = true;
          workletLoaded = true;
        } catch {
          // Graceful fallback: pure Web Audio DSP (high-pass + low-pass)
          const lowPass = localAudioContext.createBiquadFilter();
          lowPass.type = 'lowpass';
          lowPass.frequency.setValueAtTime(7500, localAudioContext.currentTime);
          highPassFilter.connect(lowPass);
          lowPass.connect(localGainNode);
          this.rnnoiseNode = null;
          this.rnnoiseReady = false;
        }

        localGainNode.connect(localDest);
        this.localAudioContext = localAudioContext;
        this.localHighPassFilter = highPassFilter;
        this.localGainNode = localGainNode;
        recorderStream = localDest.stream;
      } else {
        // Offscreen AudioContext remained suspended; fall back directly to localStream
        // so recording never hangs or outputs silence.
        try {
          await localAudioContext.close();
        } catch {
          // Ignore close error
        }
        this.localAudioContext = null;
        this.localHighPassFilter = null;
        this.localGainNode = null;
        this.rnnoiseNode = null;
        this.rnnoiseReady = false;
      }

      this.localRecorder = new IndependentTrackRecorder({
        track: 'local',
        stream: recorderStream,
        sessionId: params.sessionId,
        apiBaseUrl: params.apiBaseUrl,
        startedAtMs: params.startedAtMs,
        initialMuted: mutedNow,
        useVadGating: nrEnabledNow && workletLoaded,
        statsReporter,
      });
      this.localRecorder.start();
      micEnabled = true;
    } catch {
      micEnabled = false;
      micWarning =
        'Microphone permission unavailable — recording remote Google Meet audio only.';
      sendToBackground({
        type: 'EXTENSION_WARNING',
        code: 'MIC_FALLBACK',
        message: micWarning,
      });
    }

    this.isCapturing = true;
    sendToBackground({
      type: 'OFFSCREEN_CAPTURE_READY',
      sessionId: params.sessionId,
      micEnabled,
      warning: micWarning,
    });
  }

  public async stopAndFinalize(params: {
    sessionId: string;
    apiBaseUrl: string;
    outputLanguage: InsightLanguage;
  }): Promise<void> {
    this.isCapturing = false;
    sendToBackground({
      type: 'FINALIZATION_PROGRESS',
      sessionId: params.sessionId,
      stage: 'stopping_audio',
    });

    const [remoteBlob, localBlob] = await Promise.all([
      this.remoteRecorder ? this.remoteRecorder.stopAndGetFullRecording() : Promise.resolve(null),
      this.localRecorder ? this.localRecorder.stopAndGetFullRecording() : Promise.resolve(null),
    ]);

    if (this.rnnoiseNode) {
      try {
        this.rnnoiseNode.port.postMessage({ type: 'destroy' });
        this.rnnoiseNode.disconnect();
      } catch {
        // Ignore worklet teardown errors
      }
      this.rnnoiseNode = null;
    }
    this.rnnoiseReady = false;
    this.localHighPassFilter = null;
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
    }
    this.remoteRecorder = null;
    this.localRecorder = null;
    this.localStream = null;
    this.localGainNode = null;

    if (this.localAudioContext) {
      try {
        await this.localAudioContext.close();
      } catch {
        // Ignore close errors
      }
      this.localAudioContext = null;
    }

    if (this.audioContext) {
      try {
        await this.audioContext.close();
      } catch {
        // Ignore close errors
      }
      this.audioContext = null;
    }

    sendToBackground({
      type: 'FINALIZATION_PROGRESS',
      sessionId: params.sessionId,
      stage: 'generating_report',
    });

    // Finalize session on backend via Gemini File API (prefer remote full audio, fallback to local)
    const finalAudioBlob = remoteBlob ?? localBlob;
    const formData = new FormData();
    formData.append('output_language', params.outputLanguage);
    if (finalAudioBlob && finalAudioBlob.size > 0) {
      formData.append('audio', finalAudioBlob, `meeting-${params.sessionId}.webm`);
    }

    try {
      const response = await fetch(
        `${params.apiBaseUrl}/api/sessions/${params.sessionId}/finalize`,
        {
          method: 'POST',
          body: formData,
        },
      );

      if (!response.ok) {
        const detail = await response.text().catch(() => response.statusText);
        sendToBackground({
          type: 'EXTENSION_ERROR',
          code: 'FINALIZE_FAILED',
          message: `Finalization failed (${response.status}): ${detail.slice(0, 180)}`,
          recoverable: false,
        });
        return;
      }

      const report = (await response.json()) as FinalMeetingReport;
      sendToBackground({
        type: 'FINALIZATION_COMPLETE',
        sessionId: params.sessionId,
        report,
      });
    } catch {
      sendToBackground({
        type: 'EXTENSION_ERROR',
        code: 'BACKEND_OFFLINE',
        message: 'Could not reach backend to finalize meeting report.',
        recoverable: false,
      });
    }
  }

  private async teardownStreamsOnly(): Promise<void> {
    this.isCapturing = false;
    await Promise.all([
      this.remoteRecorder?.stopAndGetFullRecording(),
      this.localRecorder?.stopAndGetFullRecording(),
    ]);
    if (this.rnnoiseNode) {
      try {
        this.rnnoiseNode.port.postMessage({ type: 'destroy' });
        this.rnnoiseNode.disconnect();
      } catch {
        // Ignore worklet teardown errors
      }
      this.rnnoiseNode = null;
    }
    this.rnnoiseReady = false;
    this.localHighPassFilter = null;
    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.stop();
      }
    }
    this.remoteRecorder = null;
    this.localRecorder = null;
    this.localStream = null;
    this.localGainNode = null;
    if (this.localAudioContext) {
      try {
        await this.localAudioContext.close();
      } catch {
        // Ignore
      }
      this.localAudioContext = null;
    }
    if (this.audioContext) {
      try {
        await this.audioContext.close();
      } catch {
        // Ignore
      }
      this.audioContext = null;
    }
  }
}

const controller = new DualStreamAudioController();

chrome.runtime.onMessage.addListener(
  (message: BackgroundToOffscreenMessage, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'OFFSCREEN_START_CAPTURE': {
        void (async () => {
          try {
            await controller.startCapture({
              streamId: message.streamId,
              mediaSource: message.mediaSource,
              sessionId: message.sessionId,
              apiBaseUrl: message.apiBaseUrl,
              startedAtMs: message.startedAtMs,
              localUserMuted: message.localUserMuted,
              noiseReductionEnabled: message.noiseReductionEnabled,
            });
            sendResponse({ ok: true });
          } catch (error) {
            const msg =
              error instanceof Error ? error.message : 'Offscreen audio capture failed.';
            sendToBackground({
              type: 'EXTENSION_ERROR',
              code: 'OFFSCREEN_CAPTURE_ERROR',
              message: msg,
              recoverable: false,
            });
            sendResponse({ ok: false, error: msg });
          }
        })();
        return true;
      }

      case 'OFFSCREEN_SET_LOCAL_MIC_MUTED': {
        controller.setLocalMicMuted(message.muted);
        sendResponse({ ok: true });
        return;
      }

      case 'OFFSCREEN_SET_NOISE_REDUCTION': {
        controller.setNoiseReductionEnabled(message.enabled);
        sendResponse({ ok: true });
        return;
      }

      case 'OFFSCREEN_STOP_CAPTURE': {
        void (async () => {
          await controller.stopAndFinalize({
            sessionId: message.sessionId,
            apiBaseUrl: message.apiBaseUrl,
            outputLanguage: message.outputLanguage,
          });
          sendResponse({ ok: true });
        })();
        return true;
      }

      default:
        return;
    }
  },
);
