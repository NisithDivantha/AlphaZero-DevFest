/**
 * Google Meet DOM Active-Speaker & Overlap Observer.
 *
 * Scans BOTH the primary Google Meet document AND the Document Picture-in-Picture
 * window (opened automatically by Meet during screen sharing) using resilient
 * multi-signal heuristics to emit structured SpeakerInterval events and participant
 * rosters every 2 seconds.
 */

import type {
  BackgroundToContentMessage,
  ContentToBackgroundMessage,
  SpeakerInterval,
} from '../shared/messages';

const SAMPLE_INTERVAL_MS = 250;
const BATCH_FLUSH_INTERVAL_MS = 2000;
const MIN_INTERVAL_DURATION_SEC = 0.2;

const IGNORED_LABEL_PATTERNS = [
  /^mute$/i,
  /^unmute$/i,
  /^pin$/i,
  /^unpin$/i,
  /^more options$/i,
  /^remove$/i,
  /^turn (on|off)/i,
  /^present/i,
  /^stop presenting$/i,
  /^settings$/i,
  /^you are presenting$/i,
  /^bring the call back here$/i,
  /^ask gemini$/i,
];

interface DocumentPictureInPictureAPI {
  window: Window | null;
  addEventListener: (type: 'enter', listener: () => void) => void;
  removeEventListener: (type: 'enter', listener: () => void) => void;
}

interface WindowWithDocPiP extends Window {
  documentPictureInPicture?: DocumentPictureInPictureAPI;
}

interface DetectedTile {
  name: string;
  isSpeaking: boolean;
  isSelf: boolean;
}

function parseRgbChannels(cssColor: string): [number, number, number] | null {
  const match = cssColor.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Returns true if the CSS color string contains a visibly chromatic non-red accent
 * (Meet's active-speaker highlight uses Google Blue or Teal/Cyan depending on theme/PiP).
 */
function hasActiveSpeakerAccentColor(cssText: string): boolean {
  const matches = cssText.matchAll(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)/gi);
  for (const m of matches) {
    const r = Number(m[1]);
    const g = Number(m[2]);
    const b = Number(m[3]);
    const a = m[4] !== undefined ? Number(m[4]) : 1;
    if (a < 0.25) continue;

    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const saturationDelta = max - min;

    // Exclude dark grays/whites and mute-red badges (high R, low G & B)
    const isRedMuteBadge = r > 170 && g < 110 && b < 110;
    if (saturationDelta >= 38 && !isRedMuteBadge && (b >= 110 || g >= 110)) {
      return true;
    }
  }
  return false;
}

class MeetSpeakerObserver {
  private sessionId: string | null = null;
  private startedAtMs = 0;
  private isObserving = false;

  private mainObserver: MutationObserver | null = null;
  private pipObserver: MutationObserver | null = null;
  private observedPipDoc: Document | null = null;
  private sampleTimer: number | null = null;
  private flushTimer: number | null = null;
  private mutationScheduled = false;

  private currentSpeakers: string[] = [];
  private currentIntervalStartSec: number | null = null;
  private pendingIntervals: SpeakerInterval[] = [];
  private detectedLocalUserName: string | undefined;
  private knownParticipants: string[] = [];
  private lastSentRosterKey = '';

  private readonly handlePipEnter = (): void => {
    if (!this.isObserving) return;
    this.attachPipObserverIfNeeded();
    this.sampleDom();
  };

  public start(sessionId: string, startedAtMs: number): void {
    if (this.isObserving) {
      this.stop();
    }

    this.sessionId = sessionId;
    this.startedAtMs = startedAtMs;
    this.isObserving = true;
    this.currentSpeakers = [];
    this.currentIntervalStartSec = null;
    this.pendingIntervals = [];
    this.knownParticipants = [];
    this.lastSentRosterKey = '';

    this.attachMainObserver();
    this.attachPipObserverIfNeeded();

    const docPiP = (window as WindowWithDocPiP).documentPictureInPicture;
    docPiP?.addEventListener('enter', this.handlePipEnter);

    this.sampleDom();
    this.flushBatch();

    this.sampleTimer = window.setInterval(() => {
      if (this.isObserving) {
        this.attachPipObserverIfNeeded();
        this.sampleDom();
      }
    }, SAMPLE_INTERVAL_MS);

    this.flushTimer = window.setInterval(() => {
      if (this.isObserving) {
        this.flushBatch();
      }
    }, BATCH_FLUSH_INTERVAL_MS);
  }

  public stop(): void {
    if (!this.isObserving) return;

    const nowSec = this.elapsedSec();
    this.closeCurrentInterval(nowSec, true);
    this.flushBatch();

    this.isObserving = false;
    this.sessionId = null;

    const docPiP = (window as WindowWithDocPiP).documentPictureInPicture;
    docPiP?.removeEventListener('enter', this.handlePipEnter);

    this.mainObserver?.disconnect();
    this.mainObserver = null;
    this.pipObserver?.disconnect();
    this.pipObserver = null;
    this.observedPipDoc = null;

    if (this.sampleTimer !== null) {
      window.clearInterval(this.sampleTimer);
      this.sampleTimer = null;
    }
    if (this.flushTimer !== null) {
      window.clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    this.sendToBackground({
      type: 'ACTIVE_SPEAKERS_LIVE',
      speakers: [],
      isOverlap: false,
      localUserName: this.detectedLocalUserName,
      participants: this.knownParticipants,
    });
  }

  private scheduleSample = (): void => {
    if (!this.isObserving || this.mutationScheduled) return;
    this.mutationScheduled = true;
    window.requestAnimationFrame(() => {
      this.mutationScheduled = false;
      if (this.isObserving) {
        this.sampleDom();
      }
    });
  };

  private attachMainObserver(): void {
    const targetRoot = document.querySelector('[role="main"]') ?? document.body;
    if (!targetRoot) return;
    this.mainObserver = new MutationObserver(this.scheduleSample);
    this.mainObserver.observe(targetRoot, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'aria-label', 'style', 'data-is-speaking', 'data-is-muted'],
    });
  }

  private attachPipObserverIfNeeded(): void {
    const pipDoc = this.getPipDocument();
    if (!pipDoc || pipDoc === this.observedPipDoc) {
      return;
    }
    this.pipObserver?.disconnect();
    this.observedPipDoc = pipDoc;
    if (!pipDoc.body) return;
    this.pipObserver = new MutationObserver(this.scheduleSample);
    this.pipObserver.observe(pipDoc.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class', 'aria-label', 'style', 'data-is-speaking', 'data-is-muted'],
    });
  }

  private getPipDocument(): Document | null {
    try {
      const pipWin = (window as WindowWithDocPiP).documentPictureInPicture?.window;
      if (pipWin && !pipWin.closed && pipWin.document) {
        return pipWin.document;
      }
    } catch {
      // Cross-origin or closed PiP window
    }
    return null;
  }

  private getActiveDocuments(): Document[] {
    const docs: Document[] = [document];
    const pipDoc = this.getPipDocument();
    if (pipDoc) {
      docs.push(pipDoc);
    }
    return docs;
  }

  private elapsedSec(): number {
    return Math.max(0, Number(((Date.now() - this.startedAtMs) / 1000).toFixed(2)));
  }

  private sampleDom(): void {
    try {
      const docs = this.getActiveDocuments();
      this.detectLocalPresenterBannerName(docs);

      const tiles = docs.flatMap((doc) => this.discoverParticipantTiles(doc));
      const speakingNames = new Set<string>();
      const participantSet = new Set<string>(this.knownParticipants);

      for (const tile of tiles) {
        if (tile.isSelf && tile.name && tile.name.toLowerCase() !== 'you') {
          this.detectedLocalUserName = tile.name;
        } else if (!tile.isSelf && tile.name) {
          participantSet.add(tile.name);
        }

        if (tile.isSpeaking && tile.name) {
          speakingNames.add(tile.name);
        }
      }

      this.knownParticipants = Array.from(participantSet).sort((a, b) => a.localeCompare(b));

      const nextSpeakers = Array.from(speakingNames).sort((a, b) => a.localeCompare(b));
      const changed = !this.areSpeakerListsEqual(this.currentSpeakers, nextSpeakers);

      if (changed) {
        const nowSec = this.elapsedSec();
        this.closeCurrentInterval(nowSec, false);

        this.currentSpeakers = nextSpeakers;
        this.currentIntervalStartSec = nextSpeakers.length > 0 ? nowSec : null;

        this.sendToBackground({
          type: 'ACTIVE_SPEAKERS_LIVE',
          speakers: nextSpeakers,
          isOverlap: nextSpeakers.length > 1,
          localUserName: this.detectedLocalUserName,
          participants: this.knownParticipants,
        });
      }
    } catch {
      // Graceful fallback: never crash Meet tab if DOM structure shifts
    }
  }

  private detectLocalPresenterBannerName(docs: Document[]): void {
    if (this.detectedLocalUserName) return;
    for (const doc of docs) {
      const candidates = doc.querySelectorAll<HTMLElement>(
        '[data-self-name], [aria-label*="presenting" i], span, div',
      );
      for (const el of candidates) {
        if (el.children.length > 0) continue;
        const text = el.textContent?.trim() ?? '';
        if (!/\(you(?:,\s*presenting)?\)/i.test(text)) continue;
        const cleaned = text.replace(/\s*\(you(?:,\s*presenting)?\)\s*$/i, '').trim();
        if (cleaned && this.isPlausibleName(cleaned)) {
          this.detectedLocalUserName = cleaned;
          return;
        }
      }
    }
  }

  private closeCurrentInterval(endSec: number, forceKeep: boolean): void {
    if (this.currentSpeakers.length === 0 || this.currentIntervalStartSec === null) {
      return;
    }

    const startSec = this.currentIntervalStartSec;
    const duration = endSec - startSec;
    if (forceKeep || duration >= MIN_INTERVAL_DURATION_SEC) {
      this.pendingIntervals.push({
        start_sec: Number(startSec.toFixed(2)),
        end_sec: Number(Math.max(startSec, endSec).toFixed(2)),
        speakers: [...this.currentSpeakers],
        is_overlap: this.currentSpeakers.length > 1,
      });
    }

    this.currentIntervalStartSec = null;
  }

  private flushBatch(): void {
    if (!this.sessionId) return;

    if (this.currentSpeakers.length > 0 && this.currentIntervalStartSec !== null) {
      const nowSec = this.elapsedSec();
      if (nowSec - this.currentIntervalStartSec >= 1.5) {
        this.pendingIntervals.push({
          start_sec: Number(this.currentIntervalStartSec.toFixed(2)),
          end_sec: Number(nowSec.toFixed(2)),
          speakers: [...this.currentSpeakers],
          is_overlap: this.currentSpeakers.length > 1,
        });
        this.currentIntervalStartSec = nowSec;
      }
    }

    const rosterKey = `${this.detectedLocalUserName ?? ''}|${this.knownParticipants.join(',')}`;
    const rosterChanged = rosterKey !== this.lastSentRosterKey && rosterKey !== '|';

    if (this.pendingIntervals.length === 0 && !rosterChanged) return;

    this.lastSentRosterKey = rosterKey;
    const batch = this.pendingIntervals.splice(0, this.pendingIntervals.length);
    this.sendToBackground({
      type: 'SPEAKER_EVENTS_BATCH',
      sessionId: this.sessionId,
      intervals: batch,
      localUserName: this.detectedLocalUserName,
      participants: this.knownParticipants,
    });
  }

  private discoverParticipantTiles(doc: Document): DetectedTile[] {
    const candidateElements = new Set<HTMLElement>();

    const primaryNodes = doc.querySelectorAll<HTMLElement>(
      '[data-participant-id], [data-requested-participant-id]',
    );
    primaryNodes.forEach((node) => candidateElements.add(node));

    if (candidateElements.size === 0) {
      const selfNameNodes = doc.querySelectorAll<HTMLElement>('[data-self-name]');
      selfNameNodes.forEach((node) => {
        const tile =
          node.closest<HTMLElement>('[data-ssrc], [role="listitem"], [jsname]') ??
          node.parentElement;
        if (tile) candidateElements.add(tile);
      });
    }

    const tiles: DetectedTile[] = [];
    for (const tileEl of candidateElements) {
      if (!tileEl.isConnected) continue;
      const rect = tileEl.getBoundingClientRect();
      if (rect.width < 24 || rect.height < 24) continue;

      const { name, isSelf } = this.extractParticipantName(tileEl);
      if (!name) continue;
      const isSpeaking = this.isTileSpeaking(tileEl);
      tiles.push({ name, isSpeaking, isSelf });
    }

    return tiles;
  }

  private extractParticipantName(tileEl: HTMLElement): { name: string | null; isSelf: boolean } {
    let rawName: string | null = null;

    const selfNameEl = tileEl.querySelector<HTMLElement>('[data-self-name]');
    if (selfNameEl) {
      rawName =
        selfNameEl.textContent?.trim() || selfNameEl.getAttribute('data-self-name')?.trim() || null;
    }

    if (!rawName) {
      const tooltipEl = tileEl.querySelector<HTMLElement>('[data-tooltip-id], [aria-label]');
      const labelCandidate =
        tooltipEl?.textContent?.trim() || tooltipEl?.getAttribute('aria-label')?.trim() || '';
      if (labelCandidate && this.isPlausibleName(labelCandidate)) {
        rawName = labelCandidate;
      }
    }

    if (!rawName) {
      const leafSpans = tileEl.querySelectorAll<HTMLElement>('span, div');
      for (const el of leafSpans) {
        if (el.children.length > 0) continue;
        const text = el.textContent?.trim() ?? '';
        if (this.isPlausibleName(text)) {
          rawName = text;
          break;
        }
      }
    }

    if (!rawName) return { name: null, isSelf: false };

    const isSelf =
      /\(you(?:,\s*presenting)?\)/i.test(rawName) ||
      /^you$/i.test(rawName) ||
      (Boolean(this.detectedLocalUserName) &&
        rawName.toLowerCase() === this.detectedLocalUserName!.toLowerCase());

    const cleaned = rawName
      .replace(/\s*\(you(?:,\s*presenting)?\)\s*$/i, '')
      .replace(/\s*\(presenting\)\s*$/i, '')
      .trim();

    return {
      name: cleaned || (isSelf ? 'You' : null),
      isSelf,
    };
  }

  private isPlausibleName(text: string): boolean {
    if (!text || text.length < 2 || text.length > 60) return false;
    if (/^\d+:\d+$/.test(text)) return false;
    return !IGNORED_LABEL_PATTERNS.some((pattern) => pattern.test(text));
  }

  private isTileSpeaking(tileEl: HTMLElement): boolean {
    const view = tileEl.ownerDocument.defaultView ?? window;

    // 0. If explicitly muted inside the tile, skip
    const mutedIndicator = tileEl.querySelector<HTMLElement>(
      '[data-is-muted="true"], [aria-label*="microphone is off" i], [aria-label*="is muted" i]',
    );
    if (mutedIndicator) {
      const mRect = mutedIndicator.getBoundingClientRect();
      if (mRect.width > 0 && mRect.height > 0) {
        return false;
      }
    }

    // 1. Explicit semantic / ARIA speaking cues
    if (
      tileEl.getAttribute('data-is-speaking') === 'true' ||
      tileEl.querySelector(
        '[data-is-speaking="true"], [aria-label*="speaking" i], [aria-label*="talking" i]',
      )
    ) {
      return true;
    }

    // 2. Animated 3-bar sound-level indicator (Meet's equalizer dots/bars)
    const barContainers = tileEl.querySelectorAll<HTMLElement>('[jscontroller], [role="img"], div');
    for (const container of barContainers) {
      if (container.children.length !== 3) continue;
      const rect = container.getBoundingClientRect();
      if (rect.width === 0 || rect.width > 48 || rect.height === 0 || rect.height > 48) continue;

      let activeBars = 0;
      for (const child of Array.from(container.children)) {
        const el = child as HTMLElement;
        const style = view.getComputedStyle(el);
        const childHeight = parseFloat(style.height);
        const hasScaleTransform =
          style.transform !== 'none' && style.transform !== 'matrix(1, 0, 0, 1, 0, 0)';
        if (childHeight > 6 || hasScaleTransform) {
          activeBars += 1;
        }
      }
      if (activeBars >= 2) {
        return true;
      }
    }

    // 3. Google Meet active-speaker outline / border / box-shadow highlight ring
    // Check tileEl and direct overlay children (Meet renders speaking borders on an inner overlay)
    const ringCandidates: HTMLElement[] = [
      tileEl,
      ...Array.from(tileEl.children).slice(0, 4).filter((c): c is HTMLElement => c instanceof HTMLElement),
    ];
    for (const node of ringCandidates) {
      const style = view.getComputedStyle(node);
      const borderWidth = parseFloat(style.borderTopWidth) || parseFloat(style.outlineWidth) || 0;
      if (borderWidth >= 1.5 && hasActiveSpeakerAccentColor(`${style.borderColor} ${style.outlineColor}`)) {
        return true;
      }
      if (style.boxShadow && style.boxShadow !== 'none' && hasActiveSpeakerAccentColor(style.boxShadow)) {
        return true;
      }
      // Check distinct solid teal/blue active tile background accent used in PiP mode
      const rgb = parseRgbChannels(style.backgroundColor);
      if (rgb && rgb[1] > 80 && rgb[2] > 70 && rgb[1] - rgb[0] > 35 && node === tileEl) {
        return true;
      }
    }

    return false;
  }

  private areSpeakerListsEqual(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private sendToBackground(message: ContentToBackgroundMessage): void {
    try {
      void chrome.runtime.sendMessage(message).catch(() => {
        // Ignore transient disconnect when service worker restarts
      });
    } catch {
      // Extension context may have been reloaded
    }
  }
}

const observer = new MeetSpeakerObserver();

chrome.runtime.onMessage.addListener(
  (message: BackgroundToContentMessage, _sender, sendResponse) => {
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'CONTENT_START_OBSERVING':
        observer.start(message.sessionId, message.startedAtMs);
        sendResponse({ ok: true });
        return;
      case 'CONTENT_STOP_OBSERVING':
        observer.stop();
        sendResponse({ ok: true });
        return;
      default:
        return;
    }
  },
);
