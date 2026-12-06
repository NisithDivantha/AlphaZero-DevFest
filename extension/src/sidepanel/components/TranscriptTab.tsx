import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactElement } from "react";
import facilitatorLogoUrl from "../../assets/facilitator-logo.svg";
import type { InsightLanguage, TranscriptSegment } from "../../shared/messages";
import type { LocalMicMeterState } from "../hooks/useLocalMicMeter";
import { AddIcon, CloseIcon, MicIcon, OverlapIcon, TuneIcon } from "./Icons";
import { SetupDrawer } from "./SetupDrawer";

const FACILITATOR_LANGUAGES: InsightLanguage[] = ["English", "Sinhala"];

interface TranscriptTabProps {
  segments: TranscriptSegment[];
  activeSpeakers: string[];
  detectedSpeakers: string[];
  localSpeakerName: string;
  localUserMuted: boolean;
  micMeter: LocalMicMeterState;
  clipsSent: number;
  inFlightClips: number;
  totalTokensUsed: number;
  isLiveOverlap: boolean;
  isRecording: boolean;
  isOnMeetTab: boolean;
  micPermission: "granted" | "prompt" | "denied";
  onEnableMic: () => void;
  isUploadingDemo: boolean;
  insightLanguage: InsightLanguage;
  onChangeInsightLanguage: (lang: InsightLanguage) => void;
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

function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
}

interface GroupedTranscriptBubble {
  id: string;
  speaker: string;
  track: TranscriptSegment["track"];
  startTimestampSec: number;
  texts: string[];
  isOverlap: boolean;
  overlapSpeakers: string[];
}

function groupConsecutiveSegments(segments: TranscriptSegment[]): GroupedTranscriptBubble[] {
  const groups: GroupedTranscriptBubble[] = [];

  for (const seg of segments) {
    const speakerKey = seg.speaker.trim().toLowerCase();
    const last = groups[groups.length - 1];

    if (last && last.speaker.trim().toLowerCase() === speakerKey && last.track === seg.track) {
      last.texts.push(seg.text);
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
        speaker: seg.speaker,
        track: seg.track,
        startTimestampSec: seg.timestamp_sec,
        texts: [seg.text],
        isOverlap: seg.is_overlap,
        overlapSpeakers: [...seg.overlap_speakers],
      });
    }
  }

  return groups;
}

export function TranscriptTab({
  segments,
  activeSpeakers,
  detectedSpeakers,
  localSpeakerName,
  localUserMuted,
  micMeter,
  clipsSent,
  inFlightClips,
  totalTokensUsed,
  isLiveOverlap,
  isRecording,
  isOnMeetTab,
  micPermission,
  onEnableMic,
  isUploadingDemo,
  insightLanguage,
  onChangeInsightLanguage,
  meetingTitle,
  onChangeTitle,
  agendaTopics,
  onAddAgendaTopic,
  onRemoveAgendaTopic,
  keywordsInput,
  onChangeKeywordsInput,
}: TranscriptTabProps): ReactElement {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [setupDone, setSetupDone] = useState(false);
  const [draftTopic, setDraftTopic] = useState("");

  const groupedBubbles = useMemo(() => groupConsecutiveSegments(segments), [segments]);
  const showLiveActivityBubble = isRecording && (activeSpeakers.length > 0 || inFlightClips > 0);
  const showLiveStats = isRecording || clipsSent > 0 || totalTokensUsed > 0;

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [groupedBubbles.length, segments.length, showLiveActivityBubble]);

  const showOnboarding = segments.length === 0 && !isRecording;
  const micGranted = micPermission === "granted";
  const showSpeakersPanel =
    isOnMeetTab || isRecording || activeSpeakers.length > 0 || detectedSpeakers.length > 0;
  const showSpeakingNowRow = isOnMeetTab || isRecording || activeSpeakers.length > 0;
  const activeSpeakerKeys = new Set(activeSpeakers.map((name) => name.toLowerCase()));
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

  return (
    <div className="tab-panel" role="tabpanel" aria-label="Transcript">
      <div className={`scroll-content${showOnboarding ? " scroll-content--centered" : ""}`}>
        {!showOnboarding && (
          <SetupDrawer
            variant="compact"
            title={meetingTitle}
            onChangeTitle={onChangeTitle}
            agendaTopics={agendaTopics}
            onAddAgendaTopic={onAddAgendaTopic}
            onRemoveAgendaTopic={onRemoveAgendaTopic}
            keywordsInput={keywordsInput}
            onChangeKeywordsInput={onChangeKeywordsInput}
            disabled={isUploadingDemo}
          />
        )}

        {showSpeakersPanel && (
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
                  {activeSpeakers.length > 0 ? activeSpeakers.join(", ") : "No one speaking"}
                </span>
                {isLiveOverlap && (
                  <span className="speaking-overlap-icon" aria-hidden="true">
                    <OverlapIcon size={15} />
                  </span>
                )}
                {!localUserMuted && micMeter.isSpeaking ? (
                  <span
                    className="live-waveform live-waveform--active"
                    aria-label="Live microphone audio level"
                    title="Microphone active"
                  >
                    {micMeter.levels.map((level, idx) => (
                      <span
                        key={idx}
                        className="live-waveform-bar"
                        style={{ height: `${Math.round(4 + level * 14)}px` }}
                      />
                    ))}
                  </span>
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
                  micMeter.isActive && (
                    <span
                      className="live-waveform"
                      aria-label="Live microphone audio level"
                      title="Microphone active"
                    >
                      {micMeter.levels.map((level, idx) => (
                        <span
                          key={idx}
                          className="live-waveform-bar"
                          style={{ height: `${Math.round(4 + level * 14)}px` }}
                        />
                      ))}
                    </span>
                  )
                )}
              </div>
            )}

            <div className="detected-speakers-row">
              <div className="detected-speakers-header">
                <span className="detected-speakers-label">Detected Speakers</span>
                {detectedSpeakers.length > 0 && (
                  <span className="card-count">{detectedSpeakers.length}</span>
                )}
              </div>

              {detectedSpeakers.length > 0 ? (
                <div className="detected-speakers-list">
                  {detectedSpeakers.map((name) => {
                    const isCurrentlySpeaking = activeSpeakerKeys.has(name.toLowerCase());
                    const isLocalUser =
                      localSpeakerName.toLowerCase() !== "you" &&
                      name.toLowerCase() === localSpeakerName.toLowerCase();
                    return (
                      <span
                        key={name}
                        className={`speaker-tag${
                          isCurrentlySpeaking ? " speaker-tag--speaking" : ""
                        }`}
                      >
                        <span
                          className={`speaker-tag-dot${
                            isCurrentlySpeaking
                              ? isLiveOverlap
                                ? " speaker-tag-dot--overlap"
                                : " speaker-tag-dot--active"
                              : ""
                          }`}
                          aria-hidden="true"
                        />
                        <span>{isLocalUser ? `${name} (You)` : name}</span>
                      </span>
                    );
                  })}
                </div>
              ) : (
                <span className="muted-note">Detecting speakers…</span>
              )}
            </div>

            {showLiveStats && (
              <div className="live-stats-row" aria-label="Live transcription stats">
                <span className="live-stat-item">
                  <strong>{clipsSent}</strong> {clipsSent === 1 ? "clip" : "clips"} sent
                </span>
                <span className="live-stat-sep" aria-hidden="true">
                  ·
                </span>
                <span className="live-stat-item">
                  <strong>{totalTokensUsed.toLocaleString()}</strong> tokens
                </span>
                {inFlightClips > 0 && (
                  <>
                    <span className="live-stat-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="live-stat-sending">Sending to Gemini…</span>
                  </>
                )}
              </div>
            )}
          </section>
        )}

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
                  Allow microphone access once so your voice is captured separately from Google Meet
                  audio.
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
            <section className="onboarding-card onboarding-card--setup" aria-label="Meeting setup">
              <div className="setup-guide-header">
                <div className="setup-guide-title-row">
                  <span className="setup-icon-wrap" aria-hidden="true">
                    <TuneIcon size={17} />
                  </span>
                  <h2 className="setup-guide-title">Meeting Setup</h2>
                </div>
                <p className="setup-guide-desc">
                  Add a title, agenda topics, or keywords to guide the facilitator — or skip if you
                  want to start right away.
                </p>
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
              </div>

              <p className="meet-layout-tip">
                For the best speaker compatibility, switch Google Meet to <strong>Sidebar</strong>{" "}
                layout (More options → Change layout → Sidebar).
              </p>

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
              <p className="meet-layout-tip">
                For the best speaker compatibility, switch Google Meet to <strong>Sidebar</strong>{" "}
                layout (More options → Change layout → Sidebar).
              </p>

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
        ) : segments.length === 0 && !showLiveActivityBubble ? (
          <div className="empty-state">
            <span className="empty-state-logo" aria-hidden="true">
              <img src={facilitatorLogoUrl} alt="" width={34} height={34} />
            </span>
            <h2 className="empty-state-title">Listening…</h2>
            <p className="empty-state-desc">Transcript appears here in English and සිංහල.</p>
          </div>
        ) : (
          <>
            {groupedBubbles.map((bubble) => {
              const isLocal = bubble.track === "local";
              return (
                <article
                  key={bubble.id}
                  className={`transcript-card${isLocal ? " transcript-card--local" : ""}`}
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

                  <p className="transcript-text">{bubble.texts.join(" ")}</p>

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

            {showLiveActivityBubble && (
              <div className="transcript-pending-bubble" role="status" aria-live="polite">
                <span className="transcript-pending-label">
                  {activeSpeakers.length > 0
                    ? activeSpeakers.join(", ")
                    : "Transcribing audio"}
                </span>
                <span className="typing-dots" aria-hidden="true">
                  <span className="typing-dot" />
                  <span className="typing-dot" />
                  <span className="typing-dot" />
                </span>
              </div>
            )}
          </>
        )}

        <div ref={bottomRef} />
      </div>
    </div>
  );
}
