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
  /^pin to screen$/i,
  /^more options$/i,
  /^more actions$/i,
  /^remove$/i,
  /^turn (on|off)/i,
  /^present/i,
  /^stop presenting$/i,
  /^settings$/i,
  /^you are presenting$/i,
  /^bring the call back here$/i,
  /^ask gemini$/i,
  /^reframe$/i,
  /^apply visual effects$/i,
  /^visual effects$/i,
  /^backgrounds/i,
  /^microphone/i,
  /^camera/i,
  /^you(?:'re| are) muted$/i,
  /^others can't see you$/i,
  /^meeting details$/i,
  /^host controls$/i,
  /^people$/i,
  /^chat$/i,
  /^activities$/i,
  /^joining/i,
  /^\d+$/,
];

const ICON_FONT_PATTERN = /material\s*(icons|symbols)|google\s*symbols|symbols\s*(outlined|rounded|sharp)/i;
const ICON_CLASS_PATTERN = /material-icons|material-symbols|google-symbols|google-material-icons/i;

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
  isMuted: boolean;
}

function parseMatrixScale(transform: string): number | null {
  if (!transform || transform === 'none') return null;
  const match = transform.match(/^matrix\(\s*([-\d.eE]+)\s*,\s*([-\d.eE]+)/);
  if (!match) return null;
  const a = Number(match[1]);
  const b = Number(match[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.hypot(a, b);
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

interface SpeakerSnapshotPayload {
  speakers: string[];
  isOverlap: boolean;
  localUserName?: string;
  localUserMuted: boolean;
  participants: string[];
  mutedSpeakers: string[];
}

interface WindowWithFacilitatorObserver extends Window {
  __meetAiFacilitatorCleanup?: () => void;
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
  private localUserMuted = false;
  private knownParticipants: string[] = [];
  private mutedParticipants: string[] = [];
  private lastSentRosterKey = '';
  private lastLiveRosterKey = '';
  private lastPathname = window.location.pathname;

  private readonly handlePipEnter = (): void => {
    if (!this.isObserving) return;
    this.attachPipObserverIfNeeded();
    this.sampleDom();
  };

  /**
   * Lightweight live preview mode (active on Google Meet tabs even before recording starts).
   * Emits ACTIVE_SPEAKERS_LIVE for UI verification without sending backend speaker batches.
   */
  public startPreview(): void {
    if (this.isObserving) return;

    this.isObserving = true;
    this.lastPathname = window.location.pathname;
    this.attachMainObserver();
    this.attachPipObserverIfNeeded();

    const docPiP = (window as WindowWithDocPiP).documentPictureInPicture;
    docPiP?.addEventListener('enter', this.handlePipEnter);

    this.sampleDom(true);

    if (this.sampleTimer !== null) {
      window.clearInterval(this.sampleTimer);
    }
    this.sampleTimer = window.setInterval(() => {
      if (this.isObserving) {
        this.attachPipObserverIfNeeded();
        this.sampleDom();
      }
    }, SAMPLE_INTERVAL_MS);
  }

  public requestSnapshot(): SpeakerSnapshotPayload {
    if (!this.isObserving) {
      this.startPreview();
    } else {
      this.attachPipObserverIfNeeded();
      this.sampleDom(true);
    }
    return {
      speakers: [...this.currentSpeakers],
      isOverlap: this.currentSpeakers.length > 1,
      localUserName: this.detectedLocalUserName,
      localUserMuted: this.localUserMuted,
      participants: [...this.knownParticipants],
      mutedSpeakers: [...this.mutedParticipants],
    };
  }

  public dispose(): void {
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
  }

  public start(sessionId: string, startedAtMs: number): void {
    this.sessionId = sessionId;
    this.startedAtMs = startedAtMs;
    this.currentSpeakers = [];
    this.currentIntervalStartSec = null;
    this.pendingIntervals = [];
    this.knownParticipants = [];
    this.lastSentRosterKey = '';
    this.lastLiveRosterKey = '';
    this.lastPathname = window.location.pathname;

    if (!this.isObserving) {
      this.startPreview();
    } else {
      this.attachMainObserver();
      this.attachPipObserverIfNeeded();
      this.sampleDom(true);
    }

    this.flushBatch();

    if (this.flushTimer !== null) {
      window.clearInterval(this.flushTimer);
    }
    this.flushTimer = window.setInterval(() => {
      if (this.sessionId) {
        this.flushBatch();
      }
    }, BATCH_FLUSH_INTERVAL_MS);
  }

  public stop(): void {
    if (this.sessionId) {
      const nowSec = this.elapsedSec();
      this.closeCurrentInterval(nowSec, true);
      this.flushBatch();
    }

    this.sessionId = null;
    this.currentIntervalStartSec = null;
    this.pendingIntervals = [];

    if (this.flushTimer !== null) {
      window.clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    // Keep live preview running on Meet tab so speakers remain visible when idle
    this.sampleDom(true);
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
    this.mainObserver?.disconnect();
    const targetRoot = document.body;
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

  private sampleDom(forceBroadcast = false): void {
    try {
      // Reset cached roster when navigating between Meet lobby and a meeting room
      if (window.location.pathname !== this.lastPathname) {
        this.lastPathname = window.location.pathname;
        this.knownParticipants = [];
        this.detectedLocalUserName = undefined;
        this.currentSpeakers = [];
        this.currentIntervalStartSec = null;
        this.lastLiveRosterKey = '';
        forceBroadcast = true;
      }

      const docs = this.getActiveDocuments();
      this.detectLocalPresenterBannerName(docs);
      this.localUserMuted = this.detectLocalMuteState(docs);

      const tiles = docs.flatMap((doc) => this.discoverParticipantTiles(doc));
      const speakingNames = new Set<string>();
      const mutedNames = new Set<string>();
      const participantSet = new Set<string>(this.sessionId ? this.knownParticipants : []);
      let sawSelfTile = false;

      // In a solo call, the lone visible tile is the local user
      if (tiles.length === 1 && tiles[0].name) {
        tiles[0].isSelf = true;
        tiles[0].isMuted = this.localUserMuted;
        if (tiles[0].name.toLowerCase() !== 'you') {
          this.detectedLocalUserName = this.detectedLocalUserName ?? tiles[0].name;
        }
        if (this.localUserMuted) {
          tiles[0].isSpeaking = false;
        }
      }

      for (const tile of tiles) {
        if (tile.isSelf) {
          sawSelfTile = true;
          if (tile.name && tile.name.toLowerCase() !== 'you') {
            this.detectedLocalUserName = tile.name;
          }
          if (this.localUserMuted) {
            tile.isSpeaking = false;
            tile.isMuted = true;
          }
        } else if (tile.name) {
          participantSet.add(tile.name);
        }

        if (tile.name) {
          const displayLabel =
            tile.isSelf && this.detectedLocalUserName ? this.detectedLocalUserName : tile.name;
          if (tile.isSpeaking) {
            speakingNames.add(displayLabel);
          } else if (tile.isMuted) {
            mutedNames.add(displayLabel);
          }
        }
      }

      // Always include the current user in the detected speaker list so users can verify their own name
      const selfDisplayName = this.detectedLocalUserName ?? (sawSelfTile ? 'You' : undefined);
      if (selfDisplayName) {
        participantSet.add(selfDisplayName);
        if (this.localUserMuted) {
          mutedNames.add(selfDisplayName);
        }
      }

      // Never mark someone as muted if another tile shows them actively speaking
      for (const speakingName of speakingNames) {
        mutedNames.delete(speakingName);
      }

      // Also scan presentation headers, profile avatars, and "More options for <Name>" controls
      // so remote participants who are screen-sharing or off-grid are always detected.
      for (const extraName of this.discoverSupplementaryParticipants(docs)) {
        participantSet.add(extraName);
      }

      this.knownParticipants = Array.from(participantSet).sort((a, b) => a.localeCompare(b));
      this.mutedParticipants = Array.from(mutedNames).sort((a, b) => a.localeCompare(b));

      const nextSpeakers = Array.from(speakingNames).sort((a, b) => a.localeCompare(b));
      const changed = !this.areSpeakerListsEqual(this.currentSpeakers, nextSpeakers);
      const liveRosterKey = `${this.detectedLocalUserName ?? ''}|${this.localUserMuted ? '1' : '0'}|${this.knownParticipants.join(',')}|${this.mutedParticipants.join(',')}`;
      const rosterChanged = liveRosterKey !== this.lastLiveRosterKey;

      if (changed) {
        if (this.sessionId) {
          const nowSec = this.elapsedSec();
          this.closeCurrentInterval(nowSec, false);
          this.currentIntervalStartSec = nextSpeakers.length > 0 ? nowSec : null;
        }
        this.currentSpeakers = nextSpeakers;
      }

      if (forceBroadcast || changed || rosterChanged) {
        this.lastLiveRosterKey = liveRosterKey;
        this.sendToBackground({
          type: 'ACTIVE_SPEAKERS_LIVE',
          speakers: this.currentSpeakers,
          isOverlap: this.currentSpeakers.length > 1,
          localUserName: this.detectedLocalUserName,
          localUserMuted: this.localUserMuted,
          participants: this.knownParticipants,
          mutedSpeakers: this.mutedParticipants,
        });
      }
    } catch {
      // Graceful fallback: never crash Meet tab if DOM structure shifts
    }
  }

  /**
   * Reads Google Meet's own microphone toggle button in the control bar (or PiP bar)
   * to authoritatively determine whether the local user is currently muted.
   *
   * Prioritizes explicit `data-is-muted` mic controls outside participant tiles so
   * per-participant buttons ("Mute <Name>'s microphone") or presentation buttons
   * never shadow the local user's own microphone state.
   */
  private detectLocalMuteState(docs: Document[]): boolean {
    const isExcludedControl = (btn: HTMLElement, combined: string): boolean => {
      if (btn.closest('[data-participant-id], [data-requested-participant-id]')) {
        return true;
      }
      if (
        combined.includes('camera') ||
        combined.includes('video') ||
        combined.includes('caption') ||
        combined.includes('presentation') ||
        combined.includes('settings') ||
        combined.includes('audio options')
      ) {
        return true;
      }
      return false;
    };

    // Pass 1: Authoritative `data-is-muted` microphone toggle (visible first, then hidden/auto-hidden bar)
    let hiddenFallback: boolean | null = null;
    for (const doc of docs) {
      const toggleButtons = doc.querySelectorAll<HTMLElement>(
        'button[data-is-muted], [role="button"][data-is-muted]',
      );
      for (const btn of toggleButtons) {
        const label = (btn.getAttribute('aria-label') ?? '').toLowerCase();
        const tooltip = (btn.getAttribute('data-tooltip') ?? '').toLowerCase();
        const combined = `${label} ${tooltip}`;
        if (isExcludedControl(btn, combined)) continue;

        const isMicControl =
          combined.includes('microphone') ||
          combined.includes('mic') ||
          combined.includes('mute') ||
          combined.includes('unmute');
        if (!isMicControl) continue;

        const attrMuted = btn.getAttribute('data-is-muted');
        if (attrMuted !== 'true' && attrMuted !== 'false') continue;
        const mutedVal = attrMuted === 'true';

        const rect = btn.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return mutedVal;
        }
        if (hiddenFallback === null) {
          hiddenFallback = mutedVal;
        }
      }
    }
    if (hiddenFallback !== null) {
      return hiddenFallback;
    }

    // Pass 2: Explicit self-microphone ARIA labels outside participant tiles
    for (const doc of docs) {
      const micButtons = doc.querySelectorAll<HTMLElement>(
        'button[aria-label*="microphone" i], [role="button"][aria-label*="microphone" i]',
      );
      for (const btn of micButtons) {
        const label = (btn.getAttribute('aria-label') ?? '').toLowerCase();
        const tooltip = (btn.getAttribute('data-tooltip') ?? '').toLowerCase();
        const combined = `${label} ${tooltip}`;
        if (isExcludedControl(btn, combined)) continue;

        if (/\bturn on microphone\b|\bunmute microphone\b|\bunmute myself\b/i.test(combined)) {
          return true;
        }
        if (/\bturn off microphone\b|\bmute microphone\b|\bmute myself\b/i.test(combined)) {
          return false;
        }
      }
    }

    // Pass 3: Fallback to self-tile muted badge if control bar is unavailable (e.g. compact PiP)
    for (const doc of docs) {
      const selfNameNode = doc.querySelector<HTMLElement>('[data-self-name]');
      const selfTile = selfNameNode?.closest<HTMLElement>(
        '[data-participant-id], [data-requested-participant-id]',
      );
      if (selfTile && this.hasVisibleMuteBadge(selfTile)) {
        return true;
      }
    }

    return false;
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
      const isMuted = isSelf ? this.localUserMuted : this.hasVisibleMuteBadge(tileEl);
      const isSpeaking = isMuted ? false : this.isTileSpeaking(tileEl, isSelf);
      tiles.push({ name, isSpeaking, isSelf, isMuted });
    }

    return tiles;
  }

  private isIconOrControlElement(el: HTMLElement): boolean {
    if (
      el.closest(
        'button, [role="button"], [role="menu"], [role="menuitem"], [role="tooltip"], [aria-hidden="true"], i, svg',
      )
    ) {
      return true;
    }

    const className = typeof el.className === 'string' ? el.className : '';
    if (className && ICON_CLASS_PATTERN.test(className)) {
      return true;
    }

    const view = el.ownerDocument.defaultView ?? window;
    const style = view.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return true;
    }
    if (ICON_FONT_PATTERN.test(style.fontFamily)) {
      return true;
    }

    return false;
  }

  private discoverSupplementaryParticipants(docs: Document[]): string[] {
    const found = new Set<string>();

    const addIfValid = (raw: string | null | undefined) => {
      if (!raw) return;
      const cleaned = raw
        .replace(/^More options for\s+/i, '')
        .replace(/\s*\(you(?:,\s*presenting)?\)\s*$/i, '')
        .replace(/\s*\(presenting\)\s*$/i, '')
        .replace(/\s+is presenting$/i, '')
        .trim();
      if (cleaned && cleaned.toLowerCase() !== 'you' && this.isPlausibleName(cleaned)) {
        found.add(cleaned);
      }
    };

    for (const doc of docs) {
      // 1. "More options for <Name>" buttons exist on both normal tiles and presentation tiles
      doc
        .querySelectorAll<HTMLElement>('[aria-label^="More options for " i]')
        .forEach((el) => addIfValid(el.getAttribute('aria-label')));

      // 2. "<Name> is presenting" badges
      doc
        .querySelectorAll<HTMLElement>('[aria-label$=" is presenting" i]')
        .forEach((el) => addIfValid(el.getAttribute('aria-label')));

      // 3. Presentation header headings like "Nisith Diss (Presenting)"
      doc.querySelectorAll<HTMLElement>('[role="heading"]').forEach((el) => {
        const text = el.textContent?.trim() ?? '';
        if (/\(presenting\)$/i.test(text)) {
          addIfValid(text);
        }
      });

      // 4. Presenter / participant profile images carrying title="<Name>"
      doc
        .querySelectorAll<HTMLImageElement>('img[alt="User profile picture"][title]')
        .forEach((img) => addIfValid(img.getAttribute('title')));
    }

    return Array.from(found);
  }

  private extractParticipantName(tileEl: HTMLElement): { name: string | null; isSelf: boolean } {
    let rawName: string | null = null;
    let matchedSelfSignal = Boolean(
      tileEl.querySelector(
        '[aria-label*="Backgrounds and effects" i], [aria-label*="Reframe" i], [aria-label*="Apply visual effects" i]',
      ),
    );

    // 1. Explicit Google Meet self-name element
    const selfNameEl = tileEl.querySelector<HTMLElement>('[data-self-name]');
    if (selfNameEl && !this.isIconOrControlElement(selfNameEl)) {
      const candidate =
        selfNameEl.textContent?.trim() || selfNameEl.getAttribute('data-self-name')?.trim() || '';
      if (candidate && this.isPlausibleName(candidate)) {
        rawName = candidate;
        matchedSelfSignal = true;
      }
    }

    // 2. Meet's reliable "More options for <Name>" action button present on normal & presentation tiles
    if (!rawName) {
      const moreOpts = tileEl.querySelector<HTMLElement>('[aria-label^="More options for " i]');
      const label = moreOpts?.getAttribute('aria-label')?.trim() ?? '';
      const extracted = label.replace(/^More options for\s+/i, '').trim();
      if (extracted && this.isPlausibleName(extracted)) {
        rawName = extracted;
      }
    }

    // 3. Google Meet's <span class="notranslate"> participant name badge
    if (!rawName) {
      const notranslateNodes = tileEl.querySelectorAll<HTMLElement>('span.notranslate');
      for (const el of notranslateNodes) {
        if (el.children.length > 0) continue;
        if (this.isIconOrControlElement(el)) continue;
        const text = el.textContent?.trim() ?? '';
        if (this.isPlausibleName(text)) {
          rawName = text;
          break;
        }
      }
    }

    // 4. "<Name> is presenting" indicator on screen-share tiles
    if (!rawName) {
      const presentingEl = tileEl.querySelector<HTMLElement>('[aria-label$=" is presenting" i]');
      const extracted = (presentingEl?.getAttribute('aria-label') ?? '')
        .replace(/\s+is presenting$/i, '')
        .trim();
      if (extracted && this.isPlausibleName(extracted)) {
        rawName = extracted;
      }
    }

    // 5. Visible non-button, non-icon leaf text nodes inside the tile
    //    Prefer the bottom-left name badge area where Google Meet renders participant names.
    if (!rawName) {
      const tileRect = tileEl.getBoundingClientRect();
      const bottomThreshold = tileRect.top + tileRect.height * 0.52;
      let fallbackCandidate: string | null = null;

      const leafNodes = tileEl.querySelectorAll<HTMLElement>('span, div');
      for (const el of leafNodes) {
        if (el.children.length > 0) continue;
        const text = el.textContent?.trim() ?? '';
        if (!this.isPlausibleName(text)) continue;
        if (this.isIconOrControlElement(el)) continue;

        const elRect = el.getBoundingClientRect();
        if (elRect.width === 0 || elRect.height === 0) continue;

        if (elRect.bottom >= bottomThreshold) {
          rawName = text;
          break;
        }
        if (!fallbackCandidate) {
          fallbackCandidate = text;
        }
      }

      if (!rawName && fallbackCandidate) {
        rawName = fallbackCandidate;
      }
    }

    // 6. Fallback to non-control aria-label if no visible text node matched
    if (!rawName) {
      const labelledNodes = tileEl.querySelectorAll<HTMLElement>('[aria-label]');
      for (const el of labelledNodes) {
        if (this.isIconOrControlElement(el)) continue;
        const labelCandidate = el.getAttribute('aria-label')?.trim() ?? '';
        if (labelCandidate && this.isPlausibleName(labelCandidate)) {
          rawName = labelCandidate;
          break;
        }
      }
    }

    if (!rawName) return { name: null, isSelf: false };

    const isSelf =
      matchedSelfSignal ||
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
    // Reject timestamps (e.g. 14:04)
    if (/^\d+:\d+$/.test(text)) return false;
    // Reject Material Symbols / Google Icons snake_case ligatures (e.g. frame_person, more_vert, mic_off)
    if (/[a-z0-9]_[a-z0-9]/i.test(text)) return false;
    // Reject meeting codes like ioh-fpzv-tkc
    if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(text)) return false;
    return !IGNORED_LABEL_PATTERNS.some((pattern) => pattern.test(text));
  }

  private hasVisibleMuteBadge(tileEl: HTMLElement): boolean {
    const view = tileEl.ownerDocument.defaultView ?? window;

    // 1. Google Meet's authoritative tile mute class (.JHK7jb.FTMc0c).
    //    Meet keeps .FTMc0c on .JHK7jb whenever a participant is muted — including when they
    //    joined already muted or Meet temporarily adds .eLNT1d (display: none) to fade tile chrome.
    if (tileEl.querySelector('.JHK7jb.FTMc0c')) {
      return true;
    }

    // 2. Explicit semantic mute indicators inside tile (excluding camera controls)
    const mutedIndicators = tileEl.querySelectorAll<HTMLElement>(
      '[data-is-muted="true"], [aria-label*="microphone is off" i], [aria-label*="is muted" i], [aria-label*="mic is off" i]',
    );
    for (const indicator of mutedIndicators) {
      const label = (indicator.getAttribute('aria-label') ?? '').toLowerCase();
      if (label.includes('camera') || label.includes('video')) continue;
      if (indicator.getAttribute('data-is-muted') === 'true') {
        return true;
      }
      const mRect = indicator.getBoundingClientRect();
      if (mRect.width > 0 && mRect.height > 0) {
        return true;
      }
    }

    // 3. Material Symbols / Google Symbols `mic_off` ligature inside tile
    const iconCandidates = tileEl.querySelectorAll<HTMLElement>('i, span');
    for (const el of iconCandidates) {
      if (el.children.length > 0) continue;
      if (el.textContent?.trim() !== 'mic_off') continue;
      const style = view.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return true;
      }
    }

    return false;
  }

  private isTileSpeaking(tileEl: HTMLElement, isSelf: boolean): boolean {
    const view = tileEl.ownerDocument.defaultView ?? window;

    // 0. Never report a muted tile (or locally muted user) as speaking
    if (isSelf && this.localUserMuted) {
      return false;
    }
    if (this.hasVisibleMuteBadge(tileEl)) {
      return false;
    }

    // 1. Explicit semantic / ARIA speaking cues
    if (
      tileEl.getAttribute('data-is-speaking') === 'true' ||
      tileEl.querySelector(
        '[data-is-speaking="true"], [aria-label*="is speaking" i], [aria-label*="talking" i]',
      )
    ) {
      return true;
    }

    // 2. Google Meet sound-level controllers ([jsname="QgSmzd"] on both .IisKdb 3-bar equalizer and .DYfzY avatar halo)
    //    Meet updates the exact same level state on both elements even when one is hidden in avatar/video mode:
    //    - Silent: class `gjg47c` (bars at background-position-x: 0, avatar ::after at scale(0.5))
    //    - Speaking levels 1..5: background-position-x shifted away from 0 (-0.3125em..-2.5em) and/or ::after scale 0.575..0.875
    const soundControllers = tileEl.querySelectorAll<HTMLElement>('[jsname="QgSmzd"], .IisKdb');
    for (const node of soundControllers) {
      if (node.closest('button, [role="button"], [role="menu"]')) continue;
      if (node.classList.contains('gjg47c')) continue;

      // 2a. 3-bar sprite equalizer (.IisKdb)
      if (node.children.length === 3 && (node.textContent?.trim().length ?? 0) === 0) {
        for (const child of Array.from(node.children)) {
          const el = child as HTMLElement;
          const style = view.getComputedStyle(el);
          const bgPosX = parseFloat(style.backgroundPositionX);
          const hasSpriteShift = Number.isFinite(bgPosX) && Math.abs(bgPosX) >= 0.1;
          const hasCssAnim = Boolean(style.animationName && style.animationName !== 'none');
          const scale = parseMatrixScale(style.transform);
          const hasScale = scale !== null && Math.abs(scale - 1) >= 0.08;
          if (hasSpriteShift || hasCssAnim || hasScale) {
            return true;
          }
        }
      }

      // 2b. Avatar speaking halo (.DYfzY::after — note .DYfzY itself is an empty div whose visual halo is on ::after)
      if (node.children.length === 0) {
        const afterStyle = view.getComputedStyle(node, '::after');
        const scale = parseMatrixScale(afterStyle.transform);
        if (scale !== null && scale > 0.53 && scale <= 1.2) {
          return true;
        }
      }
    }

    // 3. Google Meet active-speaker avatar ring (.eXUaib.BlxGDf)
    if (tileEl.querySelector('.eXUaib.BlxGDf')) {
      return true;
    }

    // 4. Generic fallback for animated 3-bar sound equalizers in PiP or alternative Meet layouts
    const barContainers = tileEl.querySelectorAll<HTMLElement>('[jscontroller], [role="img"], div');
    for (const container of barContainers) {
      if (container.children.length !== 3) continue;
      if (container.matches('[jsname="QgSmzd"], .IisKdb')) continue;
      if (container.closest('button, [role="button"], [role="menu"]')) continue;
      if (container.querySelector('button, svg, img')) continue;
      if ((container.textContent?.trim().length ?? 0) > 0) continue;

      const rect = container.getBoundingClientRect();
      if (rect.width < 8 || rect.width > 52 || rect.height < 8 || rect.height > 52) continue;

      let validBarCount = 0;
      const heights: number[] = [];
      let scaleActive = false;

      for (const child of Array.from(container.children)) {
        const el = child as HTMLElement;
        const cRect = el.getBoundingClientRect();
        if (cRect.width < 1.5 || cRect.width > 9 || cRect.height < 1.5 || cRect.height > 32) {
          break;
        }
        validBarCount += 1;
        heights.push(cRect.height);
        const style = view.getComputedStyle(el);
        const scale = parseMatrixScale(style.transform);
        if (scale !== null && Math.abs(scale - 1) >= 0.08) {
          scaleActive = true;
        }
      }

      if (validBarCount === 3) {
        const maxH = Math.max(...heights);
        const minH = Math.min(...heights);
        if (scaleActive || (maxH >= 8 && maxH - minH >= 2.5)) {
          return true;
        }
      }
    }

    // 5. Google Meet active-speaker outline / border / box-shadow highlight ring
    //    (Never treat static dark-teal camera-off avatar backgrounds as speaking!)
    const ringCandidates: HTMLElement[] = [
      tileEl,
      ...Array.from(tileEl.children)
        .slice(0, 4)
        .filter((c): c is HTMLElement => c instanceof HTMLElement),
    ];
    for (const node of ringCandidates) {
      const style = view.getComputedStyle(node);
      const borderWidth = parseFloat(style.borderTopWidth) || parseFloat(style.outlineWidth) || 0;
      if (borderWidth >= 2 && hasActiveSpeakerAccentColor(`${style.borderColor} ${style.outlineColor}`)) {
        return true;
      }
      if (style.boxShadow && style.boxShadow !== 'none' && hasActiveSpeakerAccentColor(style.boxShadow)) {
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

const winWithObserver = window as WindowWithFacilitatorObserver;
winWithObserver.__meetAiFacilitatorCleanup?.();

const observer = new MeetSpeakerObserver();
// Begin lightweight live speaker preview immediately on Google Meet pages
observer.startPreview();

const handleRuntimeMessage = (
  message: BackgroundToContentMessage,
  _sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
) => {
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
    case 'CONTENT_REQUEST_SPEAKER_SNAPSHOT': {
      const snapshot = observer.requestSnapshot();
      sendResponse({ ok: true, ...snapshot });
      return;
    }
    default:
      return;
  }
};

chrome.runtime.onMessage.addListener(handleRuntimeMessage);
winWithObserver.__meetAiFacilitatorCleanup = () => {
  chrome.runtime.onMessage.removeListener(handleRuntimeMessage);
  observer.dispose();
};
