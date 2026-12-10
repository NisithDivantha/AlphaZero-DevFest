/**
 * Real-time RNNoise 0.2 AudioWorkletProcessor for local microphone noise suppression.
 *
 * Processes 48 kHz mono audio in 480-sample (10 ms) frames via bundled synchronous WASM,
 * streams denoised audio to the local MediaRecorder, and emits periodic neural VAD
 * probabilities so noise-only 15-second slices can be skipped before uploading to Gemini.
 */

import createRNNWasmModuleSync, {
  type RnnoiseWasmModule,
} from '@jitsi/rnnoise-wasm/dist/rnnoise-sync';

// Minimal AudioWorkletGlobalScope typings (DOM lib does not include worklet globals)
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: { processorOptions?: Record<string, unknown> }) => AudioWorkletProcessor,
): void;

const RNNOISE_FRAME_SIZE = 480;
const PCM_SCALE = 32768;
const RING_CAPACITY = 4096;
const VAD_REPORT_INTERVAL_FRAMES = 10; // ~100 ms at 10 ms per RNNoise frame

type WorkletCommand =
  | { type: 'set_bypass'; bypass: boolean }
  | { type: 'destroy' };

class RnnoiseWorkletProcessor extends AudioWorkletProcessor {
  private wasm: RnnoiseWasmModule | null = null;
  private denoiseState = 0;
  private pcmPtr = 0;
  private pcmFloatOffset = 0;

  private bypass = false;
  private reportVad = false;
  private destroyed = false;

  private readonly inRing = new Float32Array(RING_CAPACITY);
  private inRead = 0;
  private inWrite = 0;
  private inCount = 0;

  private readonly outRing = new Float32Array(RING_CAPACITY);
  private outRead = 0;
  private outWrite = 0;
  private outCount = 0;

  private framesSinceReport = 0;
  private maxVadInWindow = 0;
  private maxRmsInWindow = 0;

  constructor(options?: { processorOptions?: Record<string, unknown> }) {
    super();
    this.bypass = Boolean(options?.processorOptions?.bypass);
    this.reportVad = Boolean(options?.processorOptions?.reportVad);

    try {
      const wasm = createRNNWasmModuleSync();
      const state = wasm._rnnoise_create();
      const pcmPtr = wasm._malloc(RNNOISE_FRAME_SIZE * Float32Array.BYTES_PER_ELEMENT);

      if (!state || !pcmPtr) {
        throw new Error('Failed to allocate RNNoise WASM state or PCM buffer.');
      }

      this.wasm = wasm;
      this.denoiseState = state;
      this.pcmPtr = pcmPtr;
      this.pcmFloatOffset = pcmPtr >> 2;
      this.port.postMessage({ type: 'ready', ok: true });
    } catch (error) {
      this.port.postMessage({
        type: 'ready',
        ok: false,
        error: error instanceof Error ? error.message : 'RNNoise initialization failed.',
      });
    }

    this.port.onmessage = (event: MessageEvent<WorkletCommand>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'set_bypass') {
        this.bypass = Boolean(msg.bypass);
        this.resetRings();
      } else if (msg.type === 'destroy') {
        this.cleanup();
      }
    };
  }

  private resetRings(): void {
    this.inRead = 0;
    this.inWrite = 0;
    this.inCount = 0;
    this.outRead = 0;
    this.outWrite = 0;
    this.outCount = 0;
  }

  private cleanup(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.wasm) {
      if (this.pcmPtr) {
        this.wasm._free(this.pcmPtr);
        this.pcmPtr = 0;
      }
      if (this.denoiseState) {
        this.wasm._rnnoise_destroy(this.denoiseState);
        this.denoiseState = 0;
      }
      this.wasm = null;
    }
  }

  public process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.destroyed) return false;

    const inputChannel = inputs[0]?.[0];
    const outputChannel = outputs[0]?.[0];
    if (!outputChannel) return true;

    const blockSize = outputChannel.length;
    if (!inputChannel || inputChannel.length === 0) {
      outputChannel.fill(0);
      return true;
    }

    // Direct passthrough when user disables noise reduction or WASM failed to init
    if (this.bypass || !this.wasm || !this.denoiseState) {
      let sumSq = 0;
      for (let i = 0; i < blockSize; i += 1) {
        const s = inputChannel[i] ?? 0;
        outputChannel[i] = s;
        sumSq += s * s;
      }
      if (this.reportVad) {
        const rms = Math.sqrt(sumSq / blockSize);
        if (rms > this.maxRmsInWindow) this.maxRmsInWindow = rms;
        const pseudoVad = rms >= 0.014 ? 0.9 : 0;
        if (pseudoVad > this.maxVadInWindow) this.maxVadInWindow = pseudoVad;
        this.framesSinceReport += 1;
        if (this.framesSinceReport >= 35) {
          this.port.postMessage({
            type: 'vad',
            vad: this.maxVadInWindow,
            rms: this.maxRmsInWindow,
          });
          this.framesSinceReport = 0;
          this.maxVadInWindow = 0;
          this.maxRmsInWindow = 0;
        }
      }
      return true;
    }

    // 1. Push incoming 128-sample quantum into input ring
    for (let i = 0; i < blockSize; i += 1) {
      if (this.inCount < RING_CAPACITY) {
        this.inRing[this.inWrite] = inputChannel[i] ?? 0;
        this.inWrite = (this.inWrite + 1) & (RING_CAPACITY - 1);
        this.inCount += 1;
      }
    }

    // 2. Process complete 480-sample (10 ms) RNNoise frames
    const wasm = this.wasm;
    while (this.inCount >= RNNOISE_FRAME_SIZE) {
      const heap = wasm.HEAPF32;
      const base = this.pcmFloatOffset;

      for (let i = 0; i < RNNOISE_FRAME_SIZE; i += 1) {
        heap[base + i] = this.inRing[this.inRead] * PCM_SCALE;
        this.inRead = (this.inRead + 1) & (RING_CAPACITY - 1);
      }
      this.inCount -= RNNOISE_FRAME_SIZE;

      const vad = wasm._rnnoise_process_frame(this.denoiseState, this.pcmPtr, this.pcmPtr);
      const outHeap = wasm.HEAPF32;

      let sumSq = 0;
      for (let i = 0; i < RNNOISE_FRAME_SIZE; i += 1) {
        const raw = outHeap[base + i] / PCM_SCALE;
        const normalized = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
        sumSq += normalized * normalized;
        if (this.outCount < RING_CAPACITY) {
          this.outRing[this.outWrite] = normalized;
          this.outWrite = (this.outWrite + 1) & (RING_CAPACITY - 1);
          this.outCount += 1;
        }
      }

      if (this.reportVad) {
        const rms = Math.sqrt(sumSq / RNNOISE_FRAME_SIZE);
        if (vad > this.maxVadInWindow) this.maxVadInWindow = vad;
        if (rms > this.maxRmsInWindow) this.maxRmsInWindow = rms;

        this.framesSinceReport += 1;
        if (this.framesSinceReport >= VAD_REPORT_INTERVAL_FRAMES) {
          this.port.postMessage({
            type: 'vad',
            vad: this.maxVadInWindow,
            rms: this.maxRmsInWindow,
          });
          this.framesSinceReport = 0;
          this.maxVadInWindow = 0;
          this.maxRmsInWindow = 0;
        }
      }
    }

    // 3. Drain 128 denoised samples into output quantum
    if (this.outCount >= blockSize) {
      for (let i = 0; i < blockSize; i += 1) {
        outputChannel[i] = this.outRing[this.outRead];
        this.outRead = (this.outRead + 1) & (RING_CAPACITY - 1);
      }
      this.outCount -= blockSize;
    } else {
      outputChannel.fill(0);
    }

    return true;
  }
}

registerProcessor('rnnoise-processor', RnnoiseWorkletProcessor);
