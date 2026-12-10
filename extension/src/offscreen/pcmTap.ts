import { CAPTION_SAMPLE_RATE } from '../shared/captions';
import { resolveExtensionUrl, tryResumeAudioContext, withTimeout } from './audioUtils';

/**
 * Taps a MediaStream and delivers 100 ms frames of 16 kHz mono PCM.
 *
 * Runs in its own 16 kHz AudioContext (Chrome resamples the stream into it), so it never
 * affects playback or the recording graphs. The graph ends in a zero-gain sink because Chrome
 * only pulls audio through nodes that reach the destination.
 */
export class PcmTap {
  private constructor(
    private readonly context: AudioContext,
    private readonly source: MediaStreamAudioSourceNode,
    private readonly node: AudioWorkletNode,
    private readonly sink: GainNode,
  ) {}

  static async start(
    stream: MediaStream,
    workletUrl: string,
    onFrame: (pcm: Int16Array) => void,
  ): Promise<PcmTap> {
    const context = new AudioContext({ sampleRate: CAPTION_SAMPLE_RATE });
    try {
      if (!(await tryResumeAudioContext(context, 1500))) {
        throw new Error('Live caption audio context could not start');
      }
      await withTimeout(
        context.audioWorklet.addModule(resolveExtensionUrl(workletUrl)),
        2500,
        'PCM AudioWorklet load timed out',
      );
      const node = new AudioWorkletNode(context, 'pcm-framer', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
        onFrame(new Int16Array(event.data));
      };

      const source = context.createMediaStreamSource(stream);
      const sink = context.createGain();
      sink.gain.value = 0;
      source.connect(node);
      node.connect(sink);
      sink.connect(context.destination);
      return new PcmTap(context, source, node, sink);
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.node.port.onmessage = null;
    try {
      this.source.disconnect();
      this.node.disconnect();
      this.sink.disconnect();
    } catch {
      // already disconnected
    }
    await this.context.close().catch(() => undefined);
  }
}
