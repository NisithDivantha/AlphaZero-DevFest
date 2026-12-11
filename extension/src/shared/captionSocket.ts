import {
  CAPTION_FRAME_SEC,
  type CaptionChannel,
  type CaptionConnectionState,
  type CaptionMessage,
  encodeFrame,
  parseServerMessage,
} from './captions';

const WS_OPEN = 1;
/** The server runs one live stream per channel; "live" requires both to report in. */
const SERVER_CHANNEL_COUNT = 2;
/** Close code the server uses when the session id is unknown. Retrying cannot help. */
const CLOSE_UNKNOWN_SESSION = 4404;

/** The subset of the browser WebSocket API used here (also lets tests inject a fake). */
export interface WebSocketLike {
  readyState: number;
  binaryType: string;
  bufferedAmount: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  send(data: string | ArrayBufferLike | ArrayBufferView): void;
  close(code?: number): void;
}

export interface CaptionSocketOptions {
  url: string;
  onCaption: (caption: CaptionMessage) => void;
  onState: (state: CaptionConnectionState) => void;
  onError: (code: string, message: string) => void;
  /** Current session time in seconds; anchors each channel's clock to its first real frame. */
  nowSec?: () => number;
  createSocket?: (url: string) => WebSocketLike;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  /** Frames kept while disconnected (about 60 s at 100 ms per frame). */
  maxPendingFrames?: number;
  /** Stop queuing audio for a slow connection beyond this many unsent bytes. */
  maxBufferedBytes?: number;
  reconnectDelaysMs?: readonly number[];
}

interface PendingFrame {
  index: number;
  frame: Uint8Array;
}

interface ChannelState {
  /** Session time (s) of this channel's first frame. */
  baseSec: number;
  /** Frames captured so far; the next frame has this index. */
  captured: number;
  /** Frames waiting for a connection: a contiguous suffix of the captured frames. */
  pending: PendingFrame[];
}

/**
 * Streams PCM frames to the backend and relays captions, surviving connection drops.
 *
 * The server times captions by counting the samples it receives, so after every (re)connect
 * the `start` message tells it the session time of the first frame it will get. That keeps
 * caption times aligned with the DOM speaker timeline even when audio was buffered.
 */
export class CaptionSocket {
  private readonly opts: CaptionSocketOptions;
  private readonly channels = new Map<CaptionChannel, ChannelState>();
  private readonly serverStates = new Map<CaptionChannel, string>();
  private ws: WebSocketLike | null = null;
  private startSent = false;
  private serverReady = false;
  private everOpened = false;
  private stopping = false;
  private attempt = 0;
  private state: CaptionConnectionState = 'idle';
  private reconnectTimer: unknown = null;
  private stopTimer: unknown = null;
  private resolveStop: (() => void) | null = null;
  private stopPromise: Promise<void> | null = null;
  private droppedForBackpressure = 0;

  constructor(options: CaptionSocketOptions) {
    this.opts = options;
  }

  /**
   * Register a channel. `baseSec` is the session time of its first audio sample; it is only
   * a fallback, because with `nowSec` provided it is replaced by the arrival time of the
   * channel's first frame (which is precise even if the source started late).
   */
  addChannel(channel: CaptionChannel, baseSec: number): void {
    this.channels.set(channel, { baseSec, captured: 0, pending: [] });
  }

  connect(): void {
    if (this.stopping) return;
    this.setState(this.everOpened ? 'reconnecting' : 'connecting');
    this.open();
  }

  push(channel: CaptionChannel, pcm: Int16Array): void {
    const state = this.channels.get(channel);
    if (!state || this.stopping) return;
    if (state.captured === 0 && this.opts.nowSec) {
      state.baseSec = Math.max(0, this.opts.nowSec() - CAPTION_FRAME_SEC);
    }
    const index = state.captured++;
    const frame = encodeFrame(channel, pcm);
    const ws = this.ws;
    if (ws && this.startSent && ws.readyState === WS_OPEN) {
      if (ws.bufferedAmount > (this.opts.maxBufferedBytes ?? 1_000_000)) {
        this.droppedForBackpressure += 1; // network cannot keep up; skip rather than grow
        return;
      }
      ws.send(frame);
      return;
    }
    state.pending.push({ index, frame });
    if (state.pending.length > (this.opts.maxPendingFrames ?? 600)) state.pending.shift();
  }

  /** Ask the server to flush pending captions and close; resolves once closed or timed out. */
  stop(timeoutMs = 8000): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.clearTimer(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopPromise = new Promise<void>((resolve) => {
      this.resolveStop = resolve;
      const ws = this.ws;
      if (!ws || !this.startSent || ws.readyState !== WS_OPEN) {
        this.finishStop();
        return;
      }
      try {
        ws.send(JSON.stringify({ type: 'stop' }));
      } catch {
        this.finishStop();
        return;
      }
      this.stopTimer = this.setTimer(() => this.finishStop(), timeoutMs);
    });
    return this.stopPromise;
  }

  get frameDropsFromBackpressure(): number {
    return this.droppedForBackpressure;
  }

  // ------------------------------------------------------------------ connection

  private open(): void {
    let ws: WebSocketLike;
    try {
      ws = (this.opts.createSocket ?? ((url) => new WebSocket(url) as WebSocketLike))(
        this.opts.url,
      );
    } catch {
      this.scheduleReconnect();
      return;
    }
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => this.handleOpen(ws);
    ws.onmessage = (event) => this.handleMessage(ws, event.data);
    ws.onclose = (event) => this.handleClose(ws, event.code);
    ws.onerror = () => {
      // A close event always follows; reconnect logic lives there.
    };
    this.ws = ws;
  }

  private handleOpen(ws: WebSocketLike): void {
    if (ws !== this.ws) return;
    this.attempt = 0;
    this.everOpened = true;
    this.serverReady = false;
    this.serverStates.clear();

    const offsets: Record<CaptionChannel, number> = { local: 0, remote: 0 };
    for (const [channel, state] of this.channels) {
      const firstIndex = state.pending[0]?.index ?? state.captured;
      offsets[channel] = Number((state.baseSec + firstIndex * CAPTION_FRAME_SEC).toFixed(3));
    }
    ws.send(
      JSON.stringify({
        type: 'start',
        local_offset_sec: offsets.local,
        remote_offset_sec: offsets.remote,
      }),
    );
    this.startSent = true;
    for (const state of this.channels.values()) {
      for (const { frame } of state.pending) ws.send(frame);
      state.pending = [];
    }
    this.updateAggregateState();
  }

  private handleMessage(ws: WebSocketLike, data: unknown): void {
    if (ws !== this.ws) return;
    const message = parseServerMessage(data);
    if (!message) return;
    switch (message.type) {
      case 'ready':
        this.serverReady = true;
        this.updateAggregateState();
        break;
      case 'status':
        this.serverStates.set(message.channel, message.state);
        this.updateAggregateState();
        break;
      case 'caption': {
        const { type: _type, ...caption } = message;
        this.opts.onCaption(caption);
        break;
      }
      case 'error':
        this.opts.onError(message.code, message.message);
        break;
    }
  }

  private handleClose(ws: WebSocketLike, code: number): void {
    if (ws !== this.ws) return;
    this.ws = null;
    this.startSent = false;
    this.serverReady = false;
    this.serverStates.clear();
    if (this.stopping) {
      this.finishStop();
      return;
    }
    if (code === CLOSE_UNKNOWN_SESSION) {
      this.setState('offline');
      this.opts.onError('SESSION_UNKNOWN', 'Live captions: the backend does not know this session.');
      return;
    }
    this.setState('reconnecting');
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    const delays = this.opts.reconnectDelaysMs ?? [500, 1000, 2000, 4000, 8000];
    const delay = delays[Math.min(this.attempt, delays.length - 1)];
    this.attempt += 1;
    this.reconnectTimer = this.setTimer(() => {
      this.reconnectTimer = null;
      if (!this.stopping) this.open();
    }, delay);
  }

  private finishStop(): void {
    this.clearTimer(this.stopTimer);
    this.stopTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.startSent = false;
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
    }
    this.setState('idle');
    this.resolveStop?.();
    this.resolveStop = null;
  }

  // ------------------------------------------------------------------ state

  private updateAggregateState(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return;
    const states = [...this.serverStates.values()];
    if (!this.serverReady || states.length < SERVER_CHANNEL_COUNT) {
      this.setState('connecting');
    } else if (states.includes('reconnecting')) {
      this.setState('reconnecting');
    } else if (states.includes('connecting')) {
      this.setState('connecting');
    } else {
      this.setState('live');
    }
  }

  private setState(state: CaptionConnectionState): void {
    if (state === this.state) return;
    this.state = state;
    this.opts.onState(state);
  }

  private setTimer(callback: () => void, ms: number): unknown {
    return (this.opts.setTimer ?? ((cb, delay) => setTimeout(cb, delay)))(callback, ms);
  }

  private clearTimer(handle: unknown): void {
    if (handle === null) return;
    (this.opts.clearTimer ?? ((h) => clearTimeout(h as number)))(handle);
  }
}
