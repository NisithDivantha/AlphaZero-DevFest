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
  InsightLanguage,
  OffscreenToBackgroundMessage,
} from '../shared/messages';
import { CaptionSocket } from '../shared/captionSocket';
import { type CaptionChannel, captionsSocketUrl } from '../shared/captions';
import { tryResumeAudioContext, resolveExtensionUrl, withTimeout } from './audioUtils';
import { PcmTap } from './pcmTap';
import pcmFramerWorkletUrl from './pcmFramerWorklet?worker&url';
import rnnoiseWorkletUrl from './rnnoiseWorklet?worker&url';
import {
  describeJobProgress,
  FinalizeJobError,
  pollFinalizeJob,
  submitFinalizeJob,
} from '../shared/finalizeJob';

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

function sendToBackground(message: OffscreenToBackgroundMessage): void {
  void chrome.runtime.sendMessage(message).catch(() => {
    // Service worker may momentarily restart; ignore
  });
}

/** A full-meeting recording and the session time (s) of its first audio sample. */
interface FullRecording {
  blob: Blob;
  startOffsetSec: number;
}

/**
 * Records one audio track continuously for the whole meeting. The recording is uploaded after
 * the meeting for the final transcript; live captions use a separate PCM tap (see PcmTap).
 */
class FullTrackRecorder {
  private readonly stream: MediaStream;
  private readonly startedAtMs: number;
  private readonly mimeType = selectSupportedMimeType();
  private recorder: MediaRecorder | null = null;
  private blobs: Blob[] = [];
  private startOffsetSec = 0;

  constructor(params: { stream: MediaStream; startedAtMs: number }) {
    this.stream = params.stream;
    this.startedAtMs = params.startedAtMs;
  }

  public start(): void {
    this.blobs = [];
    this.recorder = new MediaRecorder(this.stream, { mimeType: this.mimeType });
    this.recorder.ondataavailable = (event: BlobEvent) => {
      if (event.data && event.data.size > 0) {
        this.blobs.push(event.data);
      }
    };
    // Anchor the recording to the shared session clock (same base the DOM speaker
    // observer uses) so audio time and speaker events can be aligned after the meeting.
    this.recorder.onstart = () => {
      this.startOffsetSec = Number(((Date.now() - this.startedAtMs) / 1000).toFixed(3));
    };
    this.recorder.start(5000);
  }

  public async stopAndGetFullRecording(): Promise<FullRecording | null> {
    const active = this.recorder;
    if (active && active.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        active.addEventListener('stop', () => resolve(), { once: true });
        active.stop();
      });
    }
    for (const mediaTrack of this.stream.getTracks()) {
      mediaTrack.stop();
    }
    if (this.blobs.length === 0) return null;
    return {
      blob: new Blob(this.blobs, { type: this.mimeType }),
      startOffsetSec: this.startOffsetSec,
    };
  }
}

class DualStreamAudioController {
  private audioContext: AudioContext | null = null;
  private tabSource: MediaStreamAudioSourceNode | null = null;
  private localAudioContext: AudioContext | null = null;
  private localSource: MediaStreamAudioSourceNode | null = null;
  private localHighPassFilter: BiquadFilterNode | null = null;
  private localLowPassFilter: BiquadFilterNode | null = null;
  private rnnoiseNode: AudioWorkletNode | null = null;
  private localGainNode: GainNode | null = null;
  private localDest: MediaStreamAudioDestinationNode | null = null;
  private localSink: GainNode | null = null;
  private remoteRecorder: FullTrackRecorder | null = null;
  private localRecorder: FullTrackRecorder | null = null;
  private captionSocket: CaptionSocket | null = null;
  private remoteTap: PcmTap | null = null;
  private localTap: PcmTap | null = null;
  private localStream: MediaStream | null = null;
  private localUserMuted = false;
  private noiseReductionEnabled = true;
  private isCapturing = false;
  private captureGeneration = 0;
  private captureStartedAtMs = 0;
  private localMicAcquiredAtMs = 0;
  private localRecoveryInFlight = false;
  private localRecoveryTimestamps: number[] = [];

  private async acquireLocalMicStream(useBrowserAec: boolean): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: useBrowserAec,
        noiseSuppression: false,
        autoGainControl: true,
      },
      video: false,
    });
  }

  private attachLocalTrackRecovery(stream: MediaStream, generation: number): void {
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (!this.isCapturing || generation !== this.captureGeneration) {
          return;
        }
        void this.recoverLocalMicrophone(generation);
      };
    }
  }

  /**
   * Automatically re-acquires the local microphone if Chromium/PipeWire/OS unexpectedly
   * ends the MediaStreamTrack mid-meeting, seamlessly re-wiring localSource into the
   * existing local Web Audio graph so live captions and full recording continue uninterrupted.
   */
  private async recoverLocalMicrophone(generation: number): Promise<void> {
    if (this.localRecoveryInFlight || !this.isCapturing || generation !== this.captureGeneration) {
      return;
    }

    const now = Date.now();
    this.localRecoveryTimestamps = this.localRecoveryTimestamps.filter((ts) => now - ts < 60_000);
    if (this.localRecoveryTimestamps.length >= 6) {
      sendToBackground({
        type: 'EXTENSION_WARNING',
        code: 'MIC_RECOVERY_EXHAUSTED',
        message: 'Local microphone stream ended repeatedly. Check your microphone connection.',
      });
      return;
    }
    this.localRecoveryTimestamps.push(now);
    this.localRecoveryInFlight = true;

    // An early drop (<60s after acquisition) on Linux/PipeWire is commonly triggered by
    // Chromium's WebRTC AEC loopback conflicting with tabCapture playback; fall back to
    // raw AGC capture and let our RNNoise AudioWorklet + HPF handle noise suppression.
    const droppedEarly = now - this.localMicAcquiredAtMs < 60_000;
    const retryDelaysMs = [150, 500, 1500];

    try {
      let recoveredStream: MediaStream | null = null;
      for (let attempt = 0; attempt < retryDelaysMs.length; attempt += 1) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, retryDelaysMs[attempt]));
        if (!this.isCapturing || generation !== this.captureGeneration) {
          return;
        }
        const useBrowserAec = !droppedEarly && attempt === 0;
        try {
          recoveredStream = await this.acquireLocalMicStream(useBrowserAec);
          break;
        } catch {
          // Retry with backoff
        }
      }

      if (!recoveredStream) {
        return;
      }

      if (!this.isCapturing || generation !== this.captureGeneration) {
        for (const track of recoveredStream.getTracks()) {
          track.stop();
        }
        return;
      }

      const previousStream = this.localStream;
      this.localStream = recoveredStream;
      this.localMicAcquiredAtMs = Date.now();
      for (const track of recoveredStream.getAudioTracks()) {
        track.enabled = !this.localUserMuted;
      }
      this.attachLocalTrackRecovery(recoveredStream, generation);

      if (this.localAudioContext && this.localHighPassFilter) {
        if (this.localAudioContext.state === 'suspended') {
          await tryResumeAudioContext(this.localAudioContext, 800);
        }
        if (this.localSource) {
          try {
            this.localSource.disconnect();
          } catch {
            // Ignore disconnect errors on ended source
          }
        }
        const nextSource = this.localAudioContext.createMediaStreamSource(recoveredStream);
        nextSource.connect(this.localHighPassFilter);
        this.localSource = nextSource;
      } else if (this.captionSocket) {
        // Fallback path when localAudioContext was unavailable: re-tap the recovered stream
        const previousTap = this.localTap;
        this.localTap = null;
        await previousTap?.stop();
        if (this.isCapturing && generation === this.captureGeneration) {
          this.localTap = await this.startCaptionTap(
            'local',
            recoveredStream,
            this.captureStartedAtMs,
            false,
          );
        }
      }

      if (previousStream && previousStream !== recoveredStream) {
        for (const track of previousStream.getTracks()) {
          track.onended = null;
          track.stop();
        }
      }
    } finally {
      this.localRecoveryInFlight = false;
    }
  }

  private createCaptionSocket(params: {
    sessionId: string;
    apiBaseUrl: string;
    startedAtMs: number;
  }): CaptionSocket {
    return new CaptionSocket({
      url: captionsSocketUrl(params.apiBaseUrl, params.sessionId),
      nowSec: () => (Date.now() - params.startedAtMs) / 1000,
      onCaption: (caption) =>
        sendToBackground({ type: 'CAPTION_UPDATE', sessionId: params.sessionId, caption }),
      onState: (state) =>
        sendToBackground({ type: 'CAPTION_STATUS', sessionId: params.sessionId, state }),
      onError: (code, message) =>
        sendToBackground({
          type: 'EXTENSION_WARNING',
          code: `CAPTIONS_${code.toUpperCase()}`,
          message: `Live captions: ${message}`,
        }),
    });
  }

  /**
   * Start streaming one channel's audio to the caption socket. Live captions are best-effort:
   * a failure here is reported but never stops the recording used for the final transcript.
   */
  private async startCaptionTap(
    channel: CaptionChannel,
    stream: MediaStream,
    startedAtMs: number,
    registerChannel = true,
  ): Promise<PcmTap | null> {
    const socket = this.captionSocket;
    if (!socket) return null;
    if (registerChannel) {
      socket.addChannel(channel, (Date.now() - startedAtMs) / 1000);
    }
    try {
      return await PcmTap.start(stream, pcmFramerWorkletUrl, (pcm) => socket.push(channel, pcm));
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      sendToBackground({
        type: 'EXTENSION_WARNING',
        code: 'CAPTIONS_TAP_FAILED',
        message: `Live captions unavailable for the ${channel} audio: ${reason}`,
      });
      return null;
    }
  }

  /**
   * Tap an AudioNode directly inside an already-running AudioContext (used for the denoised
   * local mic graph so audio stays on a single clock without a cross-context MediaStream hop).
   */
  private async startCaptionTapFromNode(
    channel: CaptionChannel,
    context: AudioContext,
    sourceNode: AudioNode,
    startedAtMs: number,
  ): Promise<PcmTap | null> {
    const socket = this.captionSocket;
    if (!socket) return null;
    socket.addChannel(channel, (Date.now() - startedAtMs) / 1000);
    try {
      return await PcmTap.attachToNode(context, sourceNode, pcmFramerWorkletUrl, (pcm) =>
        socket.push(channel, pcm),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown error';
      sendToBackground({
        type: 'EXTENSION_WARNING',
        code: 'CAPTIONS_TAP_FAILED',
        message: `Live captions unavailable for the ${channel} audio: ${reason}`,
      });
      return null;
    }
  }

  /** Stop audio capture for captions, then let the server flush pending captions (bounded). */
  private async stopCaptions(flushTimeoutMs: number): Promise<void> {
    const taps = [this.remoteTap, this.localTap];
    this.remoteTap = null;
    this.localTap = null;
    await Promise.all(taps.map((tap) => tap?.stop()));
    const socket = this.captionSocket;
    this.captionSocket = null;
    await socket?.stop(flushTimeoutMs);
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

    this.captureGeneration += 1;
    const generation = this.captureGeneration;
    this.captureStartedAtMs = params.startedAtMs;
    this.localRecoveryTimestamps = [];
    this.localRecoveryInFlight = false;
    this.localUserMuted = Boolean(params.localUserMuted);
    this.noiseReductionEnabled = params.noiseReductionEnabled ?? true;

    // Live captions: both channels are streamed as 16 kHz PCM over one WebSocket. The socket
    // connects only after both channels are registered, so its start offsets are accurate.
    const captionSocket = this.createCaptionSocket(params);
    this.captionSocket = captionSocket;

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
      this.tabSource = tabSource;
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

    // 3. Record the full remote track (for the final transcript) and tap it for live captions
    this.remoteRecorder = new FullTrackRecorder({
      stream: remoteStream,
      startedAtMs: params.startedAtMs,
    });
    this.remoteRecorder.start();
    this.remoteTap = await this.startCaptionTap('remote', remoteStream, params.startedAtMs);

    // 4. Capture Local User Microphone in a completely separate MediaStream (NEVER mixed to mono)
    let micEnabled = false;
    let micWarning: string | undefined;
    try {
      const localStream = await this.acquireLocalMicStream(true);
      this.localMicAcquiredAtMs = Date.now();

      // Apply the latest mute & noise-reduction state (may have been updated while getUserMedia
      // was resolving). Route through an isolated 48 kHz local Web Audio graph:
      //   localSource -> highPassFilter (85 Hz) -> RNNoise AudioWorklet -> mute GainNode -> localDest
      // Completely isolated from the remote Meet tab stream (no mono mixing).
      const mutedNow = this.localUserMuted;
      const nrEnabledNow = this.noiseReductionEnabled;
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !mutedNow;
      }
      this.attachLocalTrackRecovery(localStream, generation);
      this.localStream = localStream;

      let recorderStream: MediaStream = localStream;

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
        // Keep the 48 kHz graph continuously pulled by Chrome without looping mic audio back to speakers.
        const localSink = localAudioContext.createGain();
        localSink.gain.setValueAtTime(0, localAudioContext.currentTime);

        localSource.connect(highPassFilter);

        try {
          const resolvedWorkletUrl = resolveExtensionUrl(rnnoiseWorkletUrl);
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

          highPassFilter.connect(rnnoiseNode);
          rnnoiseNode.connect(localGainNode);
          this.rnnoiseNode = rnnoiseNode;
          this.localLowPassFilter = null;
        } catch {
          // Graceful fallback: pure Web Audio DSP (high-pass + low-pass)
          const lowPass = localAudioContext.createBiquadFilter();
          lowPass.type = 'lowpass';
          lowPass.frequency.setValueAtTime(7500, localAudioContext.currentTime);
          highPassFilter.connect(lowPass);
          lowPass.connect(localGainNode);
          this.rnnoiseNode = null;
          this.localLowPassFilter = lowPass;
        }

        localGainNode.connect(localDest);
        localGainNode.connect(localSink);
        localSink.connect(localAudioContext.destination);
        // Retain strong references to every node so V8 GC cannot collect localSource/localDest mid-call.
        this.localAudioContext = localAudioContext;
        this.localSource = localSource;
        this.localHighPassFilter = highPassFilter;
        this.localGainNode = localGainNode;
        this.localDest = localDest;
        this.localSink = localSink;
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
        this.localSource = null;
        this.localHighPassFilter = null;
        this.localLowPassFilter = null;
        this.localGainNode = null;
        this.localDest = null;
        this.localSink = null;
        this.rnnoiseNode = null;
      }

      this.localRecorder = new FullTrackRecorder({
        stream: recorderStream,
        startedAtMs: params.startedAtMs,
      });
      this.localRecorder.start();
      micEnabled = true;
      // Tap directly from localGainNode inside localAudioContext when active so Chrome never
      // stalls across a MediaStreamAudioDestinationNode -> second AudioContext boundary.
      this.localTap =
        this.localAudioContext && this.localGainNode
          ? await this.startCaptionTapFromNode(
              'local',
              this.localAudioContext,
              this.localGainNode,
              params.startedAtMs,
            )
          : await this.startCaptionTap('local', recorderStream, params.startedAtMs);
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

    captionSocket.connect();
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
    this.captureGeneration += 1;
    sendToBackground({
      type: 'FINALIZATION_PROGRESS',
      sessionId: params.sessionId,
      stage: 'stopping_audio',
    });

    // Stop feeding captions first, and give the server a moment to flush the last ones. The
    // final transcript does not depend on this: it is built from the recordings.
    await this.stopCaptions(3000);

    const [remoteRecording, localRecording] = await Promise.all([
      this.remoteRecorder ? this.remoteRecorder.stopAndGetFullRecording() : Promise.resolve(null),
      this.localRecorder ? this.localRecorder.stopAndGetFullRecording() : Promise.resolve(null),
    ]);

    await this.releaseAudioGraphs();

    sendToBackground({
      type: 'FINALIZATION_PROGRESS',
      sessionId: params.sessionId,
      stage: 'generating_report',
    });

    // Send both tracks: the backend diarizes the remote mix and treats the local track as
    // the local user. Offsets align each recording with the DOM speaker timeline.
    const formData = new FormData();
    formData.append('output_language', params.outputLanguage);
    if (remoteRecording && remoteRecording.blob.size > 0) {
      formData.append('remote_audio', remoteRecording.blob, `remote-${params.sessionId}.webm`);
      formData.append('remote_audio_offset_sec', String(remoteRecording.startOffsetSec));
    }
    if (localRecording && localRecording.blob.size > 0) {
      formData.append('local_audio', localRecording.blob, `local-${params.sessionId}.webm`);
      formData.append('local_audio_offset_sec', String(localRecording.startOffsetSec));
    }

    try {
      const job = await submitFinalizeJob(params.apiBaseUrl, params.sessionId, formData);
      const report = await pollFinalizeJob(params.apiBaseUrl, job.job_id, {
        onProgress: (current) =>
          sendToBackground({
            type: 'FINALIZATION_PROGRESS',
            sessionId: params.sessionId,
            stage: 'generating_report',
            detail: describeJobProgress(current),
          }),
      });
      sendToBackground({
        type: 'FINALIZATION_COMPLETE',
        sessionId: params.sessionId,
        report,
      });
    } catch (error) {
      if (error instanceof FinalizeJobError) {
        sendToBackground({
          type: 'EXTENSION_ERROR',
          code: 'FINALIZE_FAILED',
          message: `Final transcript failed: ${error.message.slice(0, 180)}. Your audio was kept on the server (job ${error.jobId}).`,
          recoverable: false,
        });
      } else {
        sendToBackground({
          type: 'EXTENSION_ERROR',
          code: 'BACKEND_OFFLINE',
          message: 'Could not reach backend to finalize meeting report.',
          recoverable: false,
        });
      }
    }
  }

  private async releaseAudioGraphs(): Promise<void> {
    if (this.rnnoiseNode) {
      try {
        this.rnnoiseNode.port.postMessage({ type: 'destroy' });
        this.rnnoiseNode.disconnect();
      } catch {
        // Ignore worklet teardown errors
      }
      this.rnnoiseNode = null;
    }

    for (const node of [
      this.tabSource,
      this.localSource,
      this.localHighPassFilter,
      this.localLowPassFilter,
      this.localGainNode,
      this.localDest,
      this.localSink,
    ]) {
      try {
        node?.disconnect();
      } catch {
        // Ignore disconnect errors
      }
    }
    this.tabSource = null;
    this.localSource = null;
    this.localHighPassFilter = null;
    this.localLowPassFilter = null;
    this.localGainNode = null;
    this.localDest = null;
    this.localSink = null;

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        track.onended = null;
        track.stop();
      }
    }
    this.remoteRecorder = null;
    this.localRecorder = null;
    this.localStream = null;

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
  }

  private async teardownStreamsOnly(): Promise<void> {
    this.isCapturing = false;
    this.captureGeneration += 1;
    await this.stopCaptions(500);
    await Promise.all([
      this.remoteRecorder?.stopAndGetFullRecording(),
      this.localRecorder?.stopAndGetFullRecording(),
    ]);
    await this.releaseAudioGraphs();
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
