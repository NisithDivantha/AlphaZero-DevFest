/**
 * Google Meet DOM Active-Speaker & Overlap Observer.
 *
 * Uses resilient multi-signal DOM heuristics (ARIA attributes, data-participant-id,
 * audio wave bar indicators, and active speaking rings) combined with a MutationObserver
 * and 250ms sampling loop to emit structured SpeakerInterval events every 2 seconds.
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
  /^settings$/i,
  /^you are presenting$/i,
];

interface DetectedTile {
  name: string;
  isSpeaking: boolean;
  isSelf: boolean;
}

class MeetSpeakerObserver {
  private sessionId: string | null = null;
  private startedAtMs = 0;
  private isObserving = false;

  private mutationObserver: MutationObserver | null = null;
  private sampleTimer: number | null = null;
  private flushTimer: number | null = null;
  private mutationScheduled = false;

  private currentSpeakers: string[] = [];
  private currentIntervalStartSec: number | null = null;
  private pendingIntervals: SpeakerInterval[] = [];
  private detectedLocalUserName: string | undefined;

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

    this.sampleDom();

    const targetRoot = document.querySelector('[role="main"]') ?? document.body;
    if (targetRoot) {
      this.mutationObserver = new MutationObserver(() => {
        if (!this.isObserving || this.mutationScheduled) return;
        this.mutationScheduled = true;
        window.requestAnimationFrame(() => {
          this.mutationScheduled = false;
          if (this.isObserving) {
            this.sampleDom();
          }
        });
      });

      this.mutationObserver.observe(targetRoot, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['class', 'aria-label', 'style', 'data-is-speaking', 'data-is-muted'],
      });
    }

    this.sampleTimer = window.setInterval(() => {
      if (this.isObserving) {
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

    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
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
    });
  }

  private elapsedSec(): number {
    return Math.max(0, Number(((Date.now() - this.startedAtMs) / 1000).toFixed(2)));
  }

  private sampleDom(): void {
    try {
      const tiles = this.discoverParticipantTiles();
      const speakingNames = new Set<string>();

      for (const tile of tiles) {
        if (tile.isSelf && tile.name && tile.name.toLowerCase() !== 'you') {
          this.detectedLocalUserName = tile.name;
        }
        if (tile.isSpeaking && tile.name) {
          speakingNames.add(tile.name);
        }
      }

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
        });
      }
    } catch {
      // Graceful fallback: never crash Meet tab if DOM structure shifts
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

    // Also snapshot a rolling chunk for long uninterrupted monologues so backend stays current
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

    if (this.pendingIntervals.length === 0) return;

    const batch = this.pendingIntervals.splice(0, this.pendingIntervals.length);
    this.sendToBackground({
      type: 'SPEAKER_EVENTS_BATCH',
      sessionId: this.sessionId,
      intervals: batch,
      localUserName: this.detectedLocalUserName,
    });
  }

  private discoverParticipantTiles(): DetectedTile[] {
    const candidateElements = new Set<HTMLElement>();

    const primaryNodes = document.querySelectorAll<HTMLElement>(
      '[data-participant-id], [data-requested-participant-id]',
    );
    primaryNodes.forEach((node) => candidateElements.add(node));

    if (candidateElements.size === 0) {
      const selfNameNodes = document.querySelectorAll<HTMLElement>('[data-self-name]');
      selfNameNodes.forEach((node) => {
        const tile =
          node.closest<HTMLElement>('[data-ssrc], [role="listitem"], [jsname]') ??
          node.parentElement;
        if (tile) candidateElements.add(tile);
      });
    }

    const tiles: DetectedTile[] = [];
    for (const tileEl of candidateElements) {
      if (!tileEl.isConnected || tileEl.offsetParent === null) continue;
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

    const isSelf = /\(you\)$/i.test(rawName) || /^you$/i.test(rawName);
    const cleaned = rawName
      .replace(/\s*\(you\)\s*$/i, '')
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
    // 0. If explicitly muted inside the tile, skip
    const mutedIndicator = tileEl.querySelector<HTMLElement>(
      '[data-is-muted="true"], [aria-label*="microphone is off" i], [aria-label*="is muted" i]',
    );
    if (mutedIndicator && mutedIndicator.offsetParent !== null) {
      return false;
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
        const style = window.getComputedStyle(el);
        const childHeight = parseFloat(style.height);
        const hasScaleTransform =
          style.transform !== 'none' &&
          style.transform !== 'matrix(1, 0, 0, 1, 0, 0)';
        if (childHeight > 6 || hasScaleTransform) {
          activeBars += 1;
        }
      }
      if (activeBars >= 2) {
        return true;
      }
    }

    // 3. Google Meet active-speaker blue outline ring fallback
    const tileStyle = window.getComputedStyle(tileEl);
    const borderSig = `${tileStyle.borderColor} ${tileStyle.boxShadow}`.toLowerCase();
    const hasMeetBlueRing =
      borderSig.includes('rgb(138, 180, 248)') ||
      borderSig.includes('rgb(168, 199, 250)') ||
      borderSig.includes('rgb(26, 115, 232)') ||
      borderSig.includes('rgb(102, 157, 246)');
    if (hasMeetBlueRing) {
      return true;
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
