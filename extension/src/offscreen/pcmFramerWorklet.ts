/**
 * AudioWorkletProcessor that turns the audio it receives into fixed 100 ms frames of
 * 16-bit mono PCM for live captions.
 *
 * It must run inside an AudioContext created at 16 kHz, so the browser does the resampling.
 * Stereo input (tab audio) is averaged to mono. Each finished frame is posted to the main
 * thread as a transferable ArrayBuffer (1600 samples = 3200 bytes).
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

const FRAME_SAMPLES = 1_600; // 100 ms at 16 kHz

class PcmFramerProcessor extends AudioWorkletProcessor {
  private frame = new Int16Array(FRAME_SAMPLES);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const input = inputs[0];
    if (!input || input.length === 0) return true; // no source connected yet: keep running

    const channelCount = input.length;
    const length = input[0].length;
    for (let i = 0; i < length; i += 1) {
      let sum = 0;
      for (let c = 0; c < channelCount; c += 1) sum += input[c][i];
      const sample = Math.max(-1, Math.min(1, sum / channelCount));
      this.frame[this.filled] = Math.round(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
      this.filled += 1;

      if (this.filled === FRAME_SAMPLES) {
        const buffer = this.frame.buffer;
        this.port.postMessage(buffer, [buffer]);
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-framer', PcmFramerProcessor);
