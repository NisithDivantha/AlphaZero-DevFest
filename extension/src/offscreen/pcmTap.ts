import { CAPTION_SAMPLE_RATE } from '../shared/captions';
import { resolveExtensionUrl, tryResumeAudioContext, withTimeout } from './audioUtils';

/**
 * Taps either a MediaStream (via its own 16 kHz AudioContext) or an existing AudioNode
 * inside an already-running AudioContext (e.g. the 48 kHz local denoiser graph), delivering
 * 100 ms frames of 16 kHz mono PCM.
 *
 * The graph ends in a zero-gain sink because Chrome only pulls audio through nodes that
 * reach the destination.
 */
export class PcmTap {
  private constructor(
    private readonly context: AudioContext,
    private readonly ownsContext: boolean,
    private readonly source: AudioNode,
    private readonly ownsSource: boolean,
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
      return new PcmTap(context, true, source, true, node, sink);
    } catch (error) {
      await context.close().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Attach directly to an AudioNode inside an existing AudioContext (avoiding a second
   * AudioContext and Chromium's fragile MediaStreamAudioDestinationNode -> MediaStreamAudioSourceNode
   * cross-context bridge).
   */
  static async attachToNode(
    context: AudioContext,
    sourceNode: AudioNode,
    workletUrl: string,
    onFrame: (pcm: Int16Array) => void,
  ): Promise<PcmTap> {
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

    const sink = context.createGain();
    sink.gain.setValueAtTime(0, context.currentTime);
    sourceNode.connect(node);
    node.connect(sink);
    sink.connect(context.destination);
    return new PcmTap(context, false, sourceNode, false, node, sink);
  }

  async stop(): Promise<void> {
    this.node.port.onmessage = null;
    try {
      if (this.ownsSource) {
        this.source.disconnect();
      } else {
        this.source.disconnect(this.node);
      }
      this.node.disconnect();
      this.sink.disconnect();
    } catch {
      // already disconnected
    }
    if (this.ownsContext) {
      await this.context.close().catch(() => undefined);
    }
  }
}
