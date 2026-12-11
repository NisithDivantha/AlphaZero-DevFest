import type { TranscriptSegment } from './messages';

/** Wire protocol of the backend captions WebSocket (see backend `app/captions_ws.py`). */

export type CaptionChannel = 'local' | 'remote';

export type CaptionConnectionState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'offline';

/** A caption update. Interim captions are replaced by later updates with the same id. */
export interface CaptionMessage {
  channel: CaptionChannel;
  utterance_id: string;
  text: string;
  final: boolean;
  start_sec: number;
  end_sec: number;
  speakers: string[];
  is_overlap: boolean;
}

export type CaptionServerMessage =
  | { type: 'ready' }
  | { type: 'status'; channel: CaptionChannel; state: 'connecting' | 'live' | 'reconnecting' }
  | ({ type: 'caption' } & CaptionMessage)
  | { type: 'error'; code: string; message: string };

export const CAPTION_SAMPLE_RATE = 16_000;
export const CAPTION_FRAME_SAMPLES = 1_600;
/** Duration of one audio frame in seconds (100 ms). */
export const CAPTION_FRAME_SEC = CAPTION_FRAME_SAMPLES / CAPTION_SAMPLE_RATE;

/** First byte of every binary audio frame. */
export const CAPTION_CHANNEL_IDS: Record<CaptionChannel, number> = { local: 0, remote: 1 };

/** `http://host:port` -> `ws://host:port/ws/sessions/{id}/captions` (https -> wss). */
export function captionsSocketUrl(apiBaseUrl: string, sessionId: string): string {
  const base = apiBaseUrl.replace(/\/+$/, '').replace(/^http/i, 'ws');
  return `${base}/ws/sessions/${encodeURIComponent(sessionId)}/captions`;
}

/** Frame layout: `[channel byte][PCM s16le mono 16 kHz]` (little-endian on all Chrome platforms). */
export function encodeFrame(channel: CaptionChannel, pcm: Int16Array): Uint8Array {
  const frame = new Uint8Array(1 + pcm.byteLength);
  frame[0] = CAPTION_CHANNEL_IDS[channel];
  frame.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), 1);
  return frame;
}

/** Parse a server message; returns null for anything that is not a known message. */
export function parseServerMessage(raw: unknown): CaptionServerMessage | null {
  if (typeof raw !== 'string') return null;
  try {
    const message = JSON.parse(raw) as { type?: unknown };
    switch (message.type) {
      case 'ready':
      case 'status':
      case 'caption':
      case 'error':
        return message as CaptionServerMessage;
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Convert a caption into a transcript segment. The segment id is the utterance id, so a
 * later update for the same utterance replaces the earlier (interim) one when merged.
 */
export function captionToSegment(
  caption: CaptionMessage,
  localSpeakerName: string,
  remoteFallback = 'Unknown',
): TranscriptSegment {
  const fallback = caption.channel === 'local' ? localSpeakerName : remoteFallback;
  return {
    id: caption.utterance_id,
    timestamp_sec: caption.start_sec,
    end_sec: caption.end_sec,
    speaker: caption.speakers.length > 0 ? caption.speakers.join(' + ') : fallback,
    track: caption.channel,
    text: caption.text,
    is_overlap: caption.is_overlap,
    overlap_speakers: caption.is_overlap ? caption.speakers : [],
    interim: !caption.final,
  };
}
