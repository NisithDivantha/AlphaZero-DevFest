import type { TranscriptSegment } from '../../shared/messages';

export function mergeTranscriptSegments(
  existing: TranscriptSegment[],
  incoming: TranscriptSegment[],
): TranscriptSegment[] {
  const byId = new Map<string, TranscriptSegment>();
  for (const seg of existing) {
    byId.set(seg.id, seg);
  }
  for (const seg of incoming) {
    byId.set(seg.id, seg);
  }
  return Array.from(byId.values()).sort(
    (a, b) => a.timestamp_sec - b.timestamp_sec || a.id.localeCompare(b.id),
  );
}

export function mergeUniqueSpeakers(
  ...lists: Array<Array<string | null | undefined> | undefined>
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const name = raw?.trim();
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(name);
    }
  }
  return result;
}

export function parseKeywords(input: string): string[] {
  return input
    .split(',')
    .map((kw) => kw.trim())
    .filter(Boolean);
}

export function estimateTranscriptTalkTime(segments: TranscriptSegment[]): Record<string, number> {
  const estimated: Record<string, number> = {};
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const key = seg.speaker.trim().toLowerCase();
    if (!key) continue;
    const wordCount = seg.text.trim().split(/\s+/).filter(Boolean).length;
    let estSec = Math.max(2, Math.min(15, wordCount / 2.3));
    const nextSame = segments.slice(i + 1).find((s) => s.speaker.trim().toLowerCase() === key);
    if (nextSame && nextSame.timestamp_sec > seg.timestamp_sec) {
      estSec = Math.min(estSec, Math.max(1.5, nextSame.timestamp_sec - seg.timestamp_sec));
    }
    estimated[key] = (estimated[key] ?? 0) + estSec;
  }
  return estimated;
}
