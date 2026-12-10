/**
 * AudioWorkletProcessor that turns the audio it receives into fixed 100 ms frames of
 * 16-bit mono PCM at 16 kHz for live captions.
 *
 * Supports both native 16 kHz contexts (exact 1:1 passthrough) and higher-rate contexts
 * such as 48 kHz (exact 3:1 anti-aliased decimation) or 44.1 kHz (linear resampling), so
 * local mic audio can be tapped directly inside the denoiser's AudioContext without a
 * cross-AudioContext MediaStreamAudioDestinationNode hop.
 *
 * Each finished frame is posted to the main thread as a transferable ArrayBuffer
 * (1600 samples = 3200 bytes).
 */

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
  processorCtor: new () => AudioWorkletProcessor,
): void;

declare const sampleRate: number;

const TARGET_SAMPLE_RATE = 16_000;
const FRAME_SAMPLES = 1_600; // 100 ms at 16 kHz

class PcmFramerProcessor extends AudioWorkletProcessor {
  private frame = new Int16Array(FRAME_SAMPLES);
  private filled = 0;

  private readonly inputRate = typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : TARGET_SAMPLE_RATE;
  private readonly integerFactor =
    this.inputRate >= TARGET_SAMPLE_RATE && this.inputRate % TARGET_SAMPLE_RATE === 0
      ? this.inputRate / TARGET_SAMPLE_RATE
      : 0;
  private readonly step = this.inputRate / TARGET_SAMPLE_RATE;

  // State for exact integer decimation (e.g. 48 kHz -> 16 kHz = 3:1 box filter)
  private decimSum = 0;
  private decimCount = 0;

  // State for non-integer resampling (e.g. 44.1 kHz -> 16 kHz linear interpolation)
  private fracPos = 0;
  private prevSample = 0;
  private hasPrevSample = false;

  private pushSample(rawSample: number): void {
    const safe = Number.isFinite(rawSample) ? Math.max(-1, Math.min(1, rawSample)) : 0;
    this.frame[this.filled] = Math.round(safe < 0 ? safe * 0x8000 : safe * 0x7fff);
    this.filled += 1;

    if (this.filled === FRAME_SAMPLES) {
      const buffer = this.frame.buffer;
      this.port.postMessage(buffer, [buffer]);
      this.frame = new Int16Array(FRAME_SAMPLES);
      this.filled = 0;
    }
  }

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0) return true; // no source connected yet: keep running

    const channelCount = input.length;
    const length = input[0].length;

    // Fast path 1: native 16 kHz (e.g. remote PcmTap)
    if (this.integerFactor === 1) {
      for (let i = 0; i < length; i += 1) {
        let sum = 0;
        for (let c = 0; c < channelCount; c += 1) sum += input[c][i];
        this.pushSample(sum / channelCount);
      }
      return true;
    }

    // Fast path 2: exact integer decimation (e.g. 48 kHz -> 16 kHz averages every 3 samples)
    if (this.integerFactor > 1) {
      const factor = this.integerFactor;
      for (let i = 0; i < length; i += 1) {
        let sum = 0;
        for (let c = 0; c < channelCount; c += 1) sum += input[c][i];
        this.decimSum += sum / channelCount;
        this.decimCount += 1;
        if (this.decimCount === factor) {
          this.pushSample(this.decimSum / factor);
          this.decimSum = 0;
          this.decimCount = 0;
        }
      }
      return true;
    }

    // General path: fractional linear resampling (e.g. 44.1 kHz -> 16 kHz)
    for (let i = 0; i < length; i += 1) {
      let sum = 0;
      for (let c = 0; c < channelCount; c += 1) sum += input[c][i];
      const curr = sum / channelCount;

      if (!this.hasPrevSample) {
        this.prevSample = curr;
        this.hasPrevSample = true;
        this.pushSample(curr);
        this.fracPos = this.step - 1;
        continue;
      }

      while (this.fracPos < 1) {
        const interpolated = this.prevSample + (curr - this.prevSample) * this.fracPos;
        this.pushSample(interpolated);
        this.fracPos += this.step;
      }
      this.fracPos -= 1;
      this.prevSample = curr;
    }

    return true;
  }
}

registerProcessor('pcm-framer', PcmFramerProcessor);
