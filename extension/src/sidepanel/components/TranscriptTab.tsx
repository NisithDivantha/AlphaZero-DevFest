import type { CaptionConnectionState } from "../../shared/captions";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import facilitatorLogoUrl from "../../assets/facilitator-logo.svg";
import type { AskCitation, InsightLanguage, TranscriptSegment } from "../../shared/messages";
import type { LocalMicMeterState, MicLevels } from "../hooks/useLocalMicMeter";
import {
  AddIcon,
  CloseIcon,
  LayoutSidebarIcon,
  MicIcon,
  MicOffIcon,
  OverlapIcon,
  TuneIcon,
} from "./Icons";
import { SetupDrawer } from "./SetupDrawer";

const FACILITATOR_LANGUAGES: InsightLanguage[] = ["English", "Sinhala"];
const SPEAKER_PALETTE_SIZE = 5;
const LAYOUT_TIP_DISMISSED_KEY = "facilitatorSidebarTipDismissed";

interface TranscriptTabProps {
  segments: TranscriptSegment[];
  liveSegments: TranscriptSegment[];
  activeSpeakers: string[];
  detectedSpeakers: string[];
  mutedSpeakers: string[];
  speakerTalkTimeSec: Record<string, number>;
  highlightedCitation: { citation: AskCitation; nonce: number } | null;
  localSpeakerName: string;
  localUserMuted: boolean;
  micMeter: LocalMicMeterState;
  captionState: CaptionConnectionState;
  isLiveOverlap: boolean;
  isRecording: boolean;
  isStoppingOrFinalizing: boolean;
  isOnMeetTab: boolean;
  micPermission: "granted" | "prompt" | "denied";
  onEnableMic: () => void;
  isUploadingDemo: boolean;
  insightLanguage: InsightLanguage;
  onChangeInsightLanguage: (lang: InsightLanguage) => void;
  noiseReductionEnabled: boolean;
  onToggleNoiseReduction: (enabled: boolean) => void;
  meetingTitle: string;
  onChangeTitle: (next: string) => void;
  agendaTopics: string[];
  onAddAgendaTopic: (topic: string) => void;
  onRemoveAgendaTopic: (index: number) => void;
  keywordsInput: string;
  onChangeKeywordsInput: (next: string) => void;
}

function formatTimestamp(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function formatTalkDuration(seconds: number): string {
  const safe = Math.max(0, Math.round(seconds));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
}

interface GroupedTranscriptBubble {
  id: string;
  segmentIds: string[];
  speaker: string;
  track: TranscriptSegment["track"];
  startTimestampSec: number;
  endTimestampSec: number;
  parts: TranscriptPart[];
  isOverlap: boolean;
  overlapSpeakers: string[];
}

/** A piece of bubble text; interim pieces are live captions still being recognised. */
interface TranscriptPart {
  id: string;
  text: string;
  interim: boolean;
}

function groupConsecutiveSegments(segments: TranscriptSegment[]): GroupedTranscriptBubble[] {
  const groups: GroupedTranscriptBubble[] = [];

  for (const seg of segments) {
    const speakerKey = seg.speaker.trim().toLowerCase();
    const last = groups[groups.length - 1];

    if (last && last.speaker.trim().toLowerCase() === speakerKey && last.track === seg.track) {
      last.segmentIds.push(seg.id);
      last.endTimestampSec = Math.max(last.endTimestampSec, seg.timestamp_sec);
      last.parts.push({ id: seg.id, text: seg.text, interim: Boolean(seg.interim) });
      if (seg.is_overlap) {
        last.isOverlap = true;
        for (const s of seg.overlap_speakers) {
          if (!last.overlapSpeakers.includes(s)) {
            last.overlapSpeakers.push(s);
          }
        }
      }
    } else {
      groups.push({
        id: seg.id,
        segmentIds: [seg.id],
        speaker: seg.speaker,
        track: seg.track,
        startTimestampSec: seg.timestamp_sec,
        endTimestampSec: seg.timestamp_sec,
        parts: [{ id: seg.id, text: seg.text, interim: Boolean(seg.interim) }],
        isOverlap: seg.is_overlap,
        overlapSpeakers: [...seg.overlap_speakers],
      });
    }
  }

  return groups;
}

function findMatchingBubbleId(
  bubbles: GroupedTranscriptBubble[],
  citation: AskCitation,
): string | null {
  if (bubbles.length === 0) return null;

  // 1. Exact segment ID match
  const exact = bubbles.find((b) => b.segmentIds.includes(citation.segment_id));
  if (exact) return exact.id;

  const citedSpeaker = citation.speaker.trim().toLowerCase();
  const distanceToBubble = (b: GroupedTranscriptBubble): number => {
    if (
      citation.timestamp_sec >= b.startTimestampSec &&
      citation.timestamp_sec <= b.endTimestampSec
    ) {
      return 0;
    }
    return Math.min(
      Math.abs(citation.timestamp_sec - b.startTimestampSec),
      Math.abs(citation.timestamp_sec - b.endTimestampSec),
    );
  };

  // 2. Same speaker closest in time (within 30s)
  let bestSameSpeaker: { id: string; dist: number } | null = null;
  for (const b of bubbles) {
    if (b.speaker.trim().toLowerCase() !== citedSpeaker) continue;
    const dist = distanceToBubble(b);
    if (!bestSameSpeaker || dist < bestSameSpeaker.dist) {
      bestSameSpeaker = { id: b.id, dist };
    }
  }
  if (bestSameSpeaker && bestSameSpeaker.dist <= 30) {
    return bestSameSpeaker.id;
  }

  // 3. Closest bubble by timestamp overall
  let bestAny: { id: string; dist: number } | null = null;
  for (const b of bubbles) {
    const dist = distanceToBubble(b);
    if (!bestAny || dist < bestAny.dist) {
      bestAny = { id: b.id, dist };
    }
  }
  return bestAny?.id ?? null;
}

function LocalMicWaveform({
  micMeter,
  active,
}: {
  micMeter: LocalMicMeterState;
  active: boolean;
}): ReactElement {
  const [levels, setLevels] = useState<MicLevels>(() => micMeter.getLevels());

  useEffect(() => micMeter.subscribeLevels(setLevels), [micMeter]);

  return (
    <span
      className={`live-waveform${active ? " live-waveform--active" : ""}`}
      aria-label="Live microphone audio level"
      title="Microphone active"
    >
      {levels.map((level, idx) => (
        <span
          key={idx}
          className="live-waveform-bar"
          style={{ height: `${Math.round(4 + level * 14)}px` }}
        />
      ))}
    </span>
  );
}

export function TranscriptTab({
  segments,
  liveSegments,
  activeSpeakers,
  detectedSpeakers,
  mutedSpeakers,
  speakerTalkTimeSec,
  highlightedCitation,
  localSpeakerName,
  localUserMuted,
  micMeter,
  captionState,
  isLiveOverlap,
  isRecording,
  isStoppingOrFinalizing,
  isOnMeetTab,
  micPermission,
  onEnableMic,
  isUploadingDemo,
  insightLanguage,
  onChangeInsightLanguage,
  noiseReductionEnabled,
  onToggleNoiseReduction,
  meetingTitle,
  onChangeTitle,
  agendaTopics,
  onAddAgendaTopic,
  onRemoveAgendaTopic,
  keywordsInput,
  onChangeKeywordsInput,
}: TranscriptTabProps): ReactElement {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const bubbleRefs = useRef<Map<string, HTMLElement>>(new Map());
  const skipAutoScrollRef = useRef(false);

  const [setupDone, setSetupDone] = useState(false);
  const [draftTopic, setDraftTopic] = useState("");
  const [layoutTipDismissed, setLayoutTipDismissed] = useState(false);
  const [canScrollTop, setCanScrollTop] = useState(false);
  const [canScrollBottom, setCanScrollBottom] = useState(false);
  const [highlightedBubbleId, setHighlightedBubbleId] = useState<string | null>(null);
  const [transcriptView, setTranscriptView] = useState<"cleaned" | "live">("cleaned");

  useEffect(() => {
    void (async () => {
      try {
        const stored = await chrome.storage.local.get(LAYOUT_TIP_DISMISSED_KEY);
        if (stored[LAYOUT_TIP_DISMISSED_KEY] === true) {
          setLayoutTipDismissed(true);
        }
      } catch {
        // Ignore storage unavailable outside extension context
      }
    })();
  }, []);

  const handleDismissLayoutTip = useCallback(() => {
    setLayoutTipDismissed(true);
    try {
      void chrome.storage.local.set({ [LAYOUT_TIP_DISMISSED_KEY]: true });
    } catch {
      // Ignore outside extension context
    }
  }, []);

  const hasLiveComparison = liveSegments.length > 0;
  const activeTranscriptSegments =
    transcriptView === "live" && hasLiveComparison ? liveSegments : segments;
  const groupedBubbles = useMemo(
    () => groupConsecutiveSegments(activeTranscriptSegments),
    [activeTranscriptSegments],
  );
  const cleanedBubbles = useMemo(() => groupConsecutiveSegments(segments), [segments]);
  const hasInterimCaption = useMemo(() => segments.some((seg) => seg.interim), [segments]);
  const showLiveStage = isRecording || isStoppingOrFinalizing;
  const isActivelyTranscribing =
    isRecording && (activeSpeakers.length > 0 || hasInterimCaption);
  const showOnboarding = segments.length === 0 && !showLiveStage;
  const showFinalTranscript = !showLiveStage && segments.length > 0;

  useEffect(() => {
    if (!hasLiveComparison && transcriptView === "live") {
      setTranscriptView("cleaned");
    }
  }, [hasLiveComparison, transcriptView]);

  const updateScrollFades = useCallback(() => {
    const el = scrollRef.current;
    if (!el) {
      setCanScrollTop(false);
      setCanScrollBottom(false);
      return;
    }
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 4) {
      setCanScrollTop(false);
      setCanScrollBottom(false);
      return;
    }
    setCanScrollTop(el.scrollTop > 6);
    setCanScrollBottom(el.scrollTop < maxScroll - 6);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollFades();
    const ro = new ResizeObserver(() => updateScrollFades());
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateScrollFades, showOnboarding]);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => updateScrollFades());
    return () => window.cancelAnimationFrame(raf);
  }, [groupedBubbles.length, segments.length, showLiveStage, updateScrollFades]);

  useEffect(() => {
    if (!showFinalTranscript) return;
    if (skipAutoScrollRef.current) {
      skipAutoScrollRef.current = false;
      return;
    }
    if (highlightedCitation) return;
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [groupedBubbles.length, segments.length, showFinalTranscript, highlightedCitation]);

  // Jump to and briefly highlight a clicked citation from Ask Meeting
  useEffect(() => {
    if (!highlightedCitation) return;
    if (transcriptView !== "cleaned") {
      setTranscriptView("cleaned");
    }
    const matchId = findMatchingBubbleId(cleanedBubbles, highlightedCitation.citation);
    if (!matchId) return;

    skipAutoScrollRef.current = true;
    setHighlightedBubbleId(matchId);

    const raf = window.requestAnimationFrame(() => {
      const targetEl = bubbleRefs.current.get(matchId);
      targetEl?.scrollIntoView({ behavior: "smooth", block: "center" });
      window.setTimeout(() => updateScrollFades(), 320);
    });

    const clearTimer = window.setTimeout(() => {
      setHighlightedBubbleId((prev) => (prev === matchId ? null : prev));
    }, 2800);

    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(clearTimer);
    };
  }, [cleanedBubbles, highlightedCitation, transcriptView, updateScrollFades]);

  const talkTimeEntries = useMemo(() => {
    const totalSec = detectedSpeakers.reduce(
      (sum, name) => sum + (speakerTalkTimeSec[name.trim().toLowerCase()] ?? 0),
      0,
    );
    const entries = detectedSpeakers.map((name, idx) => {
      const key = name.trim().toLowerCase();
      const seconds = speakerTalkTimeSec[key] ?? 0;
      const pct = totalSec > 0 ? Math.round((seconds / totalSec) * 100) : 0;
      return {
        name,
        key,
        seconds,
        pct,
        colorIndex: idx % SPEAKER_PALETTE_SIZE,
      };
    });
    return { totalSec, entries };
  }, [detectedSpeakers, speakerTalkTimeSec]);
  const micGranted = micPermission === "granted";
  const showSpeakersPanel =
    isOnMeetTab || isRecording || activeSpeakers.length > 0 || detectedSpeakers.length > 0;
  const showSpeakingNowRow = isOnMeetTab || isRecording || activeSpeakers.length > 0;
  const activeSpeakerKeys = new Set(activeSpeakers.map((name) => name.toLowerCase()));
  const mutedSpeakerKeys = new Set(mutedSpeakers.map((name) => name.trim().toLowerCase()));
  const localKey = localSpeakerName.trim().toLowerCase();
  const hasRemoteSpeaker = activeSpeakers.some((name) => {
    const key = name.trim().toLowerCase();
    return key !== localKey && key !== "you";
  });

  const keywordCount = keywordsInput
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean).length;
  const hasCustomSetup =
    agendaTopics.length > 0 ||
    keywordCount > 0 ||
    (meetingTitle.trim().length > 0 && meetingTitle.trim() !== "Google Meet Session");

  const setupSummaryParts: string[] = [insightLanguage];
  if (meetingTitle.trim() && meetingTitle.trim() !== "Google Meet Session") {
    setupSummaryParts.push(meetingTitle.trim());
  }
  if (agendaTopics.length > 0) setupSummaryParts.push(`${agendaTopics.length} agenda`);
  if (keywordCount > 0) setupSummaryParts.push(`${keywordCount} keywords`);

  const handleAddTopic = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draftTopic.trim();
    if (!trimmed) return;
    onAddAgendaTopic(trimmed);
    setDraftTopic("");
  };

  const speakersPanelNode = showSpeakersPanel ? (
    <section
      className={`speakers-panel${showOnboarding ? " speakers-panel--onboarding" : ""}`}
      aria-label="Speakers"
    >
      {showSpeakingNowRow && (
        <div className="speaking-now-row" role="status" aria-live="polite">
          <span
            className={`speaking-dot${
              isLiveOverlap
                ? " speaking-dot--overlap"
                : activeSpeakers.length > 0
                  ? " speaking-dot--active"
                  : ""
            }`}
            aria-hidden="true"
          />
          <span className="speaking-label">{isLiveOverlap ? "Overlap" : "Speaking"}</span>
          <span
            className={`speaking-names${
              activeSpeakers.length === 0 ? " speaking-names--idle" : ""
            }`}
          >
            {isStoppingOrFinalizing
              ? "Session paused — finalizing…"
              : activeSpeakers.length > 0
                ? activeSpeakers.join(", ")
                : "No one speaking"}
          </span>
          {isLiveOverlap && (
            <span className="speaking-overlap-icon" aria-hidden="true">
              <OverlapIcon size={15} />
            </span>
          )}
          {!localUserMuted && micMeter.isSpeaking ? (
            <LocalMicWaveform micMeter={micMeter} active />
          ) : hasRemoteSpeaker ? (
            <span
              className="live-waveform live-waveform--active live-waveform--remote"
              aria-label="Remote participant speaking"
              title="Remote participant speaking"
            >
              <span className="live-waveform-bar" />
              <span className="live-waveform-bar" />
              <span className="live-waveform-bar" />
              <span className="live-waveform-bar" />
              <span className="live-waveform-bar" />
            </span>
          ) : localUserMuted ? (
            <span className="mic-state-label">Muted</span>
          ) : (
            micMeter.isActive && <LocalMicWaveform micMeter={micMeter} active={false} />
          )}
        </div>
      )}

      <div className="detected-speakers-row">
        <div className="detected-speakers-header">
          <span className="detected-speakers-label">Detected Speakers</span>
          <span className="detected-speakers-meta">
            {talkTimeEntries.totalSec >= 1 && (
              <span className="talk-time-total">
                {formatTalkDuration(talkTimeEntries.totalSec)} talk time
              </span>
            )}
            {detectedSpeakers.length > 0 && (
              <span className="card-count">{detectedSpeakers.length}</span>
            )}
          </span>
        </div>

        {talkTimeEntries.entries.length > 0 ? (
          <>
            <div className="detected-speakers-list">
              {talkTimeEntries.entries.map((entry) => {
                const isCurrentlySpeaking = activeSpeakerKeys.has(entry.key);
                const isLocalUser =
                  localSpeakerName.toLowerCase() !== "you" &&
                  entry.key === localSpeakerName.toLowerCase();
                const isMuted =
                  !isCurrentlySpeaking &&
                  (mutedSpeakerKeys.has(entry.key) || (isLocalUser && localUserMuted));
                const hasTalkTime = entry.seconds >= 1;
                return (
                  <span
                    key={entry.name}
                    className={`speaker-tag${
                      isCurrentlySpeaking
                        ? " speaker-tag--speaking"
                        : isMuted
                          ? " speaker-tag--muted"
                          : ""
                    }`}
                    title={isMuted ? `${entry.name} is muted` : undefined}
                  >
                    <span
                      className={`speaker-tag-dot${
                        isCurrentlySpeaking
                          ? isLiveOverlap
                            ? " speaker-tag-dot--overlap"
                            : " speaker-tag-dot--active"
                          : hasTalkTime
                            ? ` speaker-palette-dot--${entry.colorIndex}`
                            : ""
                      }`}
                      aria-hidden="true"
                    />
                    <span>{isLocalUser ? `${entry.name} (You)` : entry.name}</span>
                    {isMuted && (
                      <span className="speaker-tag-muted-icon" aria-label="Muted" title="Muted">
                        <MicOffIcon size={12} />
                      </span>
                    )}
                    {hasTalkTime && (
                      <span className="speaker-tag-time">
                        {formatTalkDuration(entry.seconds)}
                        {talkTimeEntries.totalSec >= 1 ? ` · ${entry.pct}%` : ""}
                      </span>
                    )}
                  </span>
                );
              })}
            </div>

            {talkTimeEntries.totalSec >= 1 && (
              <div
                className="talk-time-bar"
                role="img"
                aria-label={`Speaker talk time distribution: ${talkTimeEntries.entries
                  .filter((e) => e.seconds >= 1)
                  .map((e) => `${e.name} ${e.pct}%`)
                  .join(", ")}`}
              >
                {talkTimeEntries.entries
                  .filter((e) => e.seconds >= 1)
                  .map((entry) => (
                    <span
                      key={entry.key}
                      className={`talk-time-segment speaker-palette-bar--${entry.colorIndex}`}
                      style={{ flexGrow: entry.seconds }}
                      title={`${entry.name}: ${formatTalkDuration(entry.seconds)} (${entry.pct}%)`}
                    />
                  ))}
              </div>
            )}
          </>
        ) : (
          <span className="muted-note">Detecting speakers…</span>
        )}
      </div>
    </section>
  ) : null;

  const liveStageStatusText = isStoppingOrFinalizing
    ? "Finalizing polished transcript"
    : captionState === "reconnecting"
      ? "Reconnecting audio stream"
      : captionState === "offline"
        ? "Recording audio for final transcript"
        : isLiveOverlap
          ? "Capturing overlapping speech"
          : isActivelyTranscribing
            ? "Transcribing live"
            : "Listening in English & සිංහල";

  return (
    <div
      className="tab-panel"
      role="tabpanel"
      aria-label={showFinalTranscript ? "Transcript" : "Live"}
    >
      {!showOnboarding && (
        <div className="transcript-pinned-header">
          <SetupDrawer
            variant="compact"
            title={meetingTitle}
            onChangeTitle={onChangeTitle}
            agendaTopics={agendaTopics}
            onAddAgendaTopic={onAddAgendaTopic}
            onRemoveAgendaTopic={onRemoveAgendaTopic}
            keywordsInput={keywordsInput}
            onChangeKeywordsInput={onChangeKeywordsInput}
            noiseReductionEnabled={noiseReductionEnabled}
            onToggleNoiseReduction={onToggleNoiseReduction}
            disabled={isUploadingDemo}
          />
          {showFinalTranscript && speakersPanelNode}
          {showFinalTranscript && hasLiveComparison && (
            <div className="transcript-version-bar">
              <div
                className="lang-segmented-pill lang-segmented-pill--full"
                role="tablist"
                aria-label="Transcript version"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={transcriptView === "cleaned"}
                  className={`lang-pill-option${
                    transcriptView === "cleaned" ? " lang-pill-option--active" : ""
                  }`}
                  onClick={() => setTranscriptView("cleaned")}
                >
                  Cleaned
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={transcriptView === "live"}
                  className={`lang-pill-option${
                    transcriptView === "live" ? " lang-pill-option--active" : ""
                  }`}
                  onClick={() => setTranscriptView("live")}
                >
                  Live Original
                </button>
              </div>
              <span className="transcript-version-hint">
                {transcriptView === "cleaned"
                  ? "Lightly cleaned for double words, odd characters & context."
                  : "Original live capture recorded during the meeting."}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="transcript-scroll-shell">
        <div
          className={`scroll-fade scroll-fade--top${canScrollTop ? " scroll-fade--visible" : ""}`}
          aria-hidden="true"
        />
        <div
          ref={scrollRef}
          onScroll={updateScrollFades}
          className={`scroll-content${
            showOnboarding || showLiveStage ? " scroll-content--centered" : ""
          }`}
        >
          {showOnboarding && speakersPanelNode}

          {showOnboarding ? (
            !micGranted ? (
              /* Step 1: Microphone Permission Required */
              <section className="onboarding-card" aria-label="Microphone permission">
                <div className="onboarding-hero">
                  <span className="onboarding-logo-halo" aria-hidden="true">
                    <img src={facilitatorLogoUrl} alt="" width={36} height={36} />
                  </span>
                  <h2 className="onboarding-title">Microphone Access Required</h2>
                  <p className="onboarding-desc">
                    Allow microphone access once so your voice is captured separately from Google
                    Meet audio.
                  </p>
                </div>
                <button
                  type="button"
                  className="m3-btn m3-btn--tonal onboarding-action-btn"
                  onClick={onEnableMic}
                >
                  <MicIcon size={16} />
                  <span>Enable Microphone</span>
                </button>
              </section>
            ) : !setupDone ? (
              /* Step 2: Guided Optional Meeting Setup */
              <section
                className="onboarding-card onboarding-card--setup"
                aria-label="Meeting setup"
              >
                <div className="setup-guide-header">
                  <div className="setup-guide-title-row">
                    <span className="setup-icon-wrap" aria-hidden="true">
                      <TuneIcon size={17} />
                    </span>
                    <h2 className="setup-guide-title">Meeting Setup</h2>
                  </div>
                </div>

                <div className="setup-guide-fields">
                  <div className="field-group">
                    <span className="field-label">Facilitator language</span>
                    <div
                      className="lang-segmented-pill lang-segmented-pill--full"
                      role="radiogroup"
                      aria-label="Facilitator response language"
                    >
                      {FACILITATOR_LANGUAGES.map((lang) => (
                        <button
                          key={lang}
                          type="button"
                          role="radio"
                          aria-checked={insightLanguage === lang}
                          className={`lang-pill-option${
                            insightLanguage === lang ? " lang-pill-option--active" : ""
                          }`}
                          onClick={() => onChangeInsightLanguage(lang)}
                        >
                          {lang}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="field-group">
                    <label className="field-label" htmlFor="onboarding-title-input">
                      Title
                    </label>
                    <input
                      id="onboarding-title-input"
                      type="text"
                      className="m3-input"
                      placeholder="DevFest Sprint Sync"
                      value={meetingTitle}
                      disabled={isUploadingDemo}
                      onChange={(e) => onChangeTitle(e.target.value)}
                    />
                  </div>

                  <div className="field-group">
                    <label className="field-label" htmlFor="onboarding-agenda-input">
                      Agenda
                    </label>
                    <form className="agenda-input-row" onSubmit={handleAddTopic}>
                      <input
                        id="onboarding-agenda-input"
                        type="text"
                        className="m3-input"
                        placeholder="Add agenda item"
                        value={draftTopic}
                        disabled={isUploadingDemo}
                        onChange={(e) => setDraftTopic(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="m3-btn m3-btn--tonal m3-btn--compact m3-btn--icon-only"
                        disabled={isUploadingDemo || !draftTopic.trim()}
                        aria-label="Add agenda topic"
                      >
                        <AddIcon size={17} />
                      </button>
                    </form>

                    {agendaTopics.length > 0 && (
                      <div className="agenda-chip-list">
                        {agendaTopics.map((topic, index) => (
                          <span key={`${topic}-${index}`} className="m3-input-chip">
                            <span className="m3-input-chip-text">{topic}</span>
                            <button
                              type="button"
                              className="m3-chip-remove"
                              onClick={() => onRemoveAgendaTopic(index)}
                              aria-label={`Remove agenda item ${topic}`}
                            >
                              <CloseIcon size={14} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="field-group">
                    <label className="field-label" htmlFor="onboarding-keywords-input">
                      Keywords
                    </label>
                    <input
                      id="onboarding-keywords-input"
                      type="text"
                      className="m3-input"
                      placeholder="Kavindi, Cloud Run, FastAPI"
                      value={keywordsInput}
                      disabled={isUploadingDemo}
                      onChange={(e) => onChangeKeywordsInput(e.target.value)}
                    />
                  </div>

                  <div className="setting-toggle-row">
                    <div className="setting-toggle-copy">
                      <span className="setting-toggle-title">Mic noise reduction</span>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={noiseReductionEnabled}
                      aria-label="Toggle microphone noise reduction"
                      className={`m3-switch${noiseReductionEnabled ? " m3-switch--on" : ""}`}
                      disabled={isUploadingDemo}
                      onClick={() => onToggleNoiseReduction(!noiseReductionEnabled)}
                    >
                      <span className="m3-switch-thumb" />
                    </button>
                  </div>
                </div>

                <div className="setup-guide-footer">
                  <button
                    type="button"
                    className="m3-btn m3-btn--outlined m3-btn--compact"
                    onClick={() => setSetupDone(true)}
                  >
                    Skip
                  </button>
                  {hasCustomSetup && (
                    <button
                      type="button"
                      className="m3-btn m3-btn--tonal m3-btn--compact"
                      onClick={() => setSetupDone(true)}
                    >
                      Done
                    </button>
                  )}
                </div>
              </section>
            ) : (
              /* Step 3: Ready to Facilitate */
              <section className="onboarding-card" aria-label="Ready to facilitate">
                <div className="onboarding-hero">
                  <span className="onboarding-logo-halo" aria-hidden="true">
                    <img src={facilitatorLogoUrl} alt="" width={36} height={36} />
                  </span>
                  <h2 className="onboarding-title">Ready to Facilitate</h2>
                  <p className="onboarding-desc">
                    {setupSummaryParts.length > 0
                      ? setupSummaryParts.join(" · ")
                      : "Click Start Facilitator below when you are ready."}
                  </p>
                </div>
                <button
                  type="button"
                  className="m3-btn m3-btn--outlined m3-btn--compact onboarding-edit-btn"
                  onClick={() => setSetupDone(false)}
                >
                  <TuneIcon size={15} />
                  <span>Edit Setup</span>
                </button>
              </section>
            )
          ) : showLiveStage ? (
            <section
              className={`live-stage${
                isLiveOverlap
                  ? " live-stage--overlap"
                  : activeSpeakers.length > 0
                    ? " live-stage--speaking"
                    : ""
              }`}
              aria-label="Live speaking activity"
            >
              <div className="live-stage-ambient" aria-hidden="true" />

              <div className="live-stage-header">
                <div
                  className={`live-stage-pill${
                    isLiveOverlap
                      ? " live-stage-pill--overlap"
                      : isActivelyTranscribing
                        ? " live-stage-pill--active"
                        : ""
                  }`}
                  role="status"
                  aria-live="polite"
                >
                  {isLiveOverlap ? (
                    <span className="live-stage-pill-overlap-icon" aria-hidden="true">
                      <OverlapIcon size={14} />
                    </span>
                  ) : (
                    <span
                      className={`live-stage-pill-dot${
                        isStoppingOrFinalizing
                          ? " live-stage-pill-dot--finalizing"
                          : captionState === "offline"
                            ? " live-stage-pill-dot--offline"
                            : " live-stage-pill-dot--live"
                      }`}
                      aria-hidden="true"
                    />
                  )}
                  <span className="live-stage-pill-text">{liveStageStatusText}</span>
                  <span
                    className={`typing-dots live-stage-pill-dots${
                      isActivelyTranscribing || isStoppingOrFinalizing
                        ? " live-stage-pill-dots--visible"
                        : ""
                    }`}
                    aria-hidden="true"
                  >
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                    <span className="typing-dot" />
                  </span>
                </div>
              </div>

              {talkTimeEntries.entries.length > 0 ? (
                <div
                  className={`live-stage-orbs${
                    talkTimeEntries.entries.length === 1
                      ? " live-stage-orbs--single"
                      : talkTimeEntries.entries.length === 2
                        ? " live-stage-orbs--pair"
                        : ""
                  }`}
                >
                  {talkTimeEntries.entries.map((entry) => {
                    const isCurrentlySpeaking =
                      !isStoppingOrFinalizing && activeSpeakerKeys.has(entry.key);
                    const isLocalUser =
                      localSpeakerName.toLowerCase() !== "you" &&
                      entry.key === localSpeakerName.toLowerCase();
                    const isMuted =
                      !isCurrentlySpeaking &&
                      (mutedSpeakerKeys.has(entry.key) || (isLocalUser && localUserMuted));
                    const hasTalkTime = entry.seconds >= 1;
                    const displayName = isLocalUser ? `${entry.name} (You)` : entry.name;

                    return (
                      <div
                        key={entry.name}
                        className={`live-orb live-orb--color-${entry.colorIndex}${
                          isCurrentlySpeaking ? " live-orb--speaking" : ""
                        }${isCurrentlySpeaking && isLiveOverlap ? " live-orb--overlap" : ""}${
                          isMuted ? " live-orb--muted" : ""
                        }`}
                        title={
                          isMuted
                            ? `${entry.name} is muted`
                            : isCurrentlySpeaking
                              ? `${entry.name} is speaking`
                              : entry.name
                        }
                      >
                        <div className="live-orb-visual">
                          <span className="live-orb-aura" aria-hidden="true">
                            <span className="live-orb-glow" />
                            <span className="live-orb-ring live-orb-ring--1" />
                            <span className="live-orb-ring live-orb-ring--2" />
                          </span>
                          <span className="live-orb-core" aria-hidden="true">
                            {getInitials(entry.name)}
                          </span>
                          {isMuted && (
                            <span
                              className="live-orb-muted-badge"
                              aria-label="Muted"
                              title="Muted"
                            >
                              <MicOffIcon size={12} />
                            </span>
                          )}
                        </div>

                        <div className="live-orb-wave-slot" aria-hidden="true">
                          {isLocalUser && !localUserMuted && micMeter.isActive ? (
                            <LocalMicWaveform micMeter={micMeter} active={isCurrentlySpeaking} />
                          ) : isCurrentlySpeaking ? (
                            <span className="live-waveform live-waveform--active live-waveform--remote">
                              <span className="live-waveform-bar" />
                              <span className="live-waveform-bar" />
                              <span className="live-waveform-bar" />
                              <span className="live-waveform-bar" />
                              <span className="live-waveform-bar" />
                            </span>
                          ) : (
                            <span className="live-orb-idle-wave">
                              <span className="live-orb-idle-dot" />
                              <span className="live-orb-idle-dot" />
                              <span className="live-orb-idle-dot" />
                            </span>
                          )}
                        </div>

                        <span className="live-orb-name">{displayName}</span>
                        <span className="live-orb-meta">
                          {isMuted
                            ? "Muted"
                            : isCurrentlySpeaking
                              ? "Speaking"
                              : hasTalkTime
                                ? `${formatTalkDuration(entry.seconds)} · ${entry.pct}%`
                                : "Listening"}
                        </span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="live-stage-solo">
                  <div className="live-orb live-orb--color-0 live-orb--speaking">
                    <div className="live-orb-visual">
                      <span className="live-orb-aura" aria-hidden="true">
                        <span className="live-orb-glow" />
                        <span className="live-orb-ring live-orb-ring--1" />
                        <span className="live-orb-ring live-orb-ring--2" />
                      </span>
                      <span className="live-orb-core live-orb-core--logo" aria-hidden="true">
                        <img src={facilitatorLogoUrl} alt="" width={34} height={34} />
                      </span>
                    </div>
                  </div>
                  <p className="live-stage-solo-label">Detecting meeting participants…</p>
                </div>
              )}

              <div className="live-stage-footer">
                {talkTimeEntries.totalSec >= 1 && (
                  <div className="live-stage-talkbar">
                    <div className="live-stage-talkbar-head">
                      <span>Talk time</span>
                      <span className="talk-time-total">
                        {formatTalkDuration(talkTimeEntries.totalSec)}
                      </span>
                    </div>
                    <div
                      className="talk-time-bar"
                      role="img"
                      aria-label={`Speaker talk time distribution: ${talkTimeEntries.entries
                        .filter((e) => e.seconds >= 1)
                        .map((e) => `${e.name} ${e.pct}%`)
                        .join(", ")}`}
                    >
                      {talkTimeEntries.entries
                        .filter((e) => e.seconds >= 1)
                        .map((entry) => (
                          <span
                            key={entry.key}
                            className={`talk-time-segment speaker-palette-bar--${entry.colorIndex}`}
                            style={{ flexGrow: entry.seconds }}
                            title={`${entry.name}: ${formatTalkDuration(entry.seconds)} (${entry.pct}%)`}
                          />
                        ))}
                    </div>
                  </div>
                )}

                <p className="live-stage-footnote">
                  {isStoppingOrFinalizing
                    ? "Building your clean bilingual transcript and facilitator summary."
                    : "Your polished transcript will appear here once the meeting ends."}
                </p>
              </div>
            </section>
          ) : (
            <>
              {groupedBubbles.map((bubble) => {
                const isLocal = bubble.track === "local";
                const isHighlighted = highlightedBubbleId === bubble.id;
                return (
                  <article
                    key={bubble.id}
                    ref={(node) => {
                      if (node) {
                        bubbleRefs.current.set(bubble.id, node);
                      } else {
                        bubbleRefs.current.delete(bubble.id);
                      }
                    }}
                    className={`transcript-card${isLocal ? " transcript-card--local" : ""}${
                      isHighlighted ? " transcript-card--highlighted" : ""
                    }`}
                  >
                    <div className="transcript-card-meta">
                      <div className="speaker-identity">
                        <span className="speaker-avatar" aria-hidden="true">
                          {getInitials(bubble.speaker)}
                        </span>
                        <span className="speaker-name">
                          {bubble.speaker}
                          {isLocal && bubble.speaker.toLowerCase() !== "you" ? " (You)" : ""}
                        </span>
                      </div>
                      <time className="transcript-time">
                        {formatTimestamp(bubble.startTimestampSec)}
                      </time>
                    </div>

                    <p className="transcript-text">
                      {bubble.parts.map((part, index) => (
                        <span
                          key={part.id}
                          className={part.interim ? "transcript-interim" : undefined}
                        >
                          {index > 0 ? " " : ""}
                          {part.text}
                        </span>
                      ))}
                    </p>

                    {bubble.isOverlap && (
                      <span className="overlap-note">
                        <OverlapIcon size={13} />
                        <span>
                          Overlap
                          {bubble.overlapSpeakers.length > 0
                            ? ` · ${bubble.overlapSpeakers.join(" + ")}`
                            : ""}
                        </span>
                      </span>
                    )}
                  </article>
                );
              })}
            </>
          )}

          {showOnboarding && !layoutTipDismissed && (
            <aside className="meet-layout-banner" aria-label="Google Meet layout recommendation">
              <span className="meet-layout-banner-icon" aria-hidden="true">
                <LayoutSidebarIcon size={16} />
              </span>
              <div className="meet-layout-banner-body">
                <span className="meet-layout-banner-title">
                  Use <strong>Sidebar</strong> layout in Google Meet
                </span>
                <span className="meet-layout-banner-path">
                  Best speaker detection · More options (⋮) → Change layout → Sidebar
                </span>
              </div>
              <button
                type="button"
                className="meet-layout-banner-dismiss"
                onClick={handleDismissLayoutTip}
                aria-label="Dismiss layout tip"
                title="Dismiss"
              >
                <CloseIcon size={14} />
              </button>
            </aside>
          )}

          <div ref={bottomRef} />
        </div>
        <div
          className={`scroll-fade scroll-fade--bottom${
            canScrollBottom ? " scroll-fade--visible" : ""
          }`}
          aria-hidden="true"
        />
      </div>
    </div>
  );
}
