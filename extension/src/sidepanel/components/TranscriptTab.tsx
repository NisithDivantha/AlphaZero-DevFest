import { useEffect, useRef, type ReactElement } from 'react';
import facilitatorLogoUrl from '../../assets/facilitator-logo.svg';
import type { TranscriptSegment } from '../../shared/messages';
import { CheckCircleIcon, OverlapIcon, UploadAudioIcon } from './Icons';
import { SetupDrawer } from './SetupDrawer';

interface TranscriptTabProps {
  segments: TranscriptSegment[];
  activeSpeakers: string[];
  detectedSpeakers: string[];
  localSpeakerName: string;
  isLiveOverlap: boolean;
  isRecording: boolean;
  isOnMeetTab: boolean;
  micPermission: 'granted' | 'prompt' | 'denied';
  onEnableMic: () => void;
  onTriggerDemoUpload: () => void;
  isUploadingDemo: boolean;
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
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
}

export function TranscriptTab({
  segments,
  activeSpeakers,
  detectedSpeakers,
  localSpeakerName,
  isLiveOverlap,
  isRecording,
  isOnMeetTab,
  micPermission,
  onEnableMic,
  onTriggerDemoUpload,
  isUploadingDemo,
  meetingTitle,
  onChangeTitle,
  agendaTopics,
  onAddAgendaTopic,
  onRemoveAgendaTopic,
  keywordsInput,
  onChangeKeywordsInput,
}: TranscriptTabProps): ReactElement {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [segments.length]);

  const showOnboarding = segments.length === 0 && !isRecording;
  const micGranted = micPermission === 'granted';
  const showSpeakersPanel =
    isOnMeetTab || isRecording || activeSpeakers.length > 0 || detectedSpeakers.length > 0;
  const showSpeakingNowRow = isOnMeetTab || isRecording || activeSpeakers.length > 0;
  const activeSpeakerKeys = new Set(activeSpeakers.map((name) => name.toLowerCase()));

  return (
    <div className="tab-panel" role="tabpanel" aria-label="Transcript">
      <div className={`scroll-content${showOnboarding ? ' scroll-content--centered' : ''}`}>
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
            className={`speakers-panel${showOnboarding ? ' speakers-panel--onboarding' : ''}`}
            aria-label="Speakers"
          >
            {showSpeakingNowRow && (
              <div className="speaking-now-row" role="status" aria-live="polite">
                <span
                  className={`speaking-dot${
                    isLiveOverlap
                      ? ' speaking-dot--overlap'
                      : activeSpeakers.length > 0
                        ? ' speaking-dot--active'
                        : ''
                  }`}
                  aria-hidden="true"
                />
                <span className="speaking-label">
                  {isLiveOverlap ? 'Overlap' : 'Speaking'}
                </span>
                <span
                  className={`speaking-names${
                    activeSpeakers.length === 0 ? ' speaking-names--idle' : ''
                  }`}
                >
                  {activeSpeakers.length > 0 ? activeSpeakers.join(', ') : 'No one speaking'}
                </span>
                {isLiveOverlap && (
                  <span className="speaking-overlap-icon" aria-hidden="true">
                    <OverlapIcon size={15} />
                  </span>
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
                      localSpeakerName.toLowerCase() !== 'you' &&
                      name.toLowerCase() === localSpeakerName.toLowerCase();
                    return (
                      <span
                        key={name}
                        className={`speaker-tag${
                          isCurrentlySpeaking ? ' speaker-tag--speaking' : ''
                        }`}
                      >
                        <span
                          className={`speaker-tag-dot${
                            isCurrentlySpeaking
                              ? isLiveOverlap
                                ? ' speaker-tag-dot--overlap'
                                : ' speaker-tag-dot--active'
                              : ''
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
          </section>
        )}

        {showOnboarding ? (
          <section className="onboarding-card" aria-label="Session setup checklist">
            <div className="onboarding-hero">
              <span className="onboarding-logo-halo" aria-hidden="true">
                <img src={facilitatorLogoUrl} alt="" width={38} height={38} />
              </span>
              <h2 className="onboarding-title">Ready to Facilitate</h2>
            </div>

            <div className="checklist-stack">
              {/* Step 1: Microphone */}
              <div
                className={`checklist-row${
                  micGranted ? ' checklist-row--done' : ' checklist-row--attention'
                }`}
              >
                <span
                  className={`step-badge${micGranted ? ' step-badge--done' : ' step-badge--amber'}`}
                  aria-hidden="true"
                >
                  {micGranted ? <CheckCircleIcon size={14} /> : '1'}
                </span>
                <span className="checklist-title">Microphone</span>
                {micGranted ? (
                  <span className="checklist-state-text checklist-state-text--done">Ready</span>
                ) : (
                  <button
                    type="button"
                    className="m3-btn m3-btn--glass-accent m3-btn--compact"
                    onClick={onEnableMic}
                  >
                    Enable Mic
                  </button>
                )}
              </div>

              {/* Step 2: Expandable Meeting Setup */}
              <SetupDrawer
                variant="embedded"
                stepNumber={2}
                title={meetingTitle}
                onChangeTitle={onChangeTitle}
                agendaTopics={agendaTopics}
                onAddAgendaTopic={onAddAgendaTopic}
                onRemoveAgendaTopic={onRemoveAgendaTopic}
                keywordsInput={keywordsInput}
                onChangeKeywordsInput={onChangeKeywordsInput}
                disabled={isUploadingDemo}
              />

              {/* Step 3: Demo Audio */}
              <div className="checklist-row">
                <span className="step-badge" aria-hidden="true">
                  3
                </span>
                <span className="checklist-title">Demo Audio</span>
                <button
                  type="button"
                  className="m3-btn m3-btn--tonal m3-btn--compact"
                  onClick={onTriggerDemoUpload}
                  disabled={isUploadingDemo}
                  title="Upload a .mp3, .webm, or .wav recording"
                >
                  <UploadAudioIcon size={15} />
                  <span>{isUploadingDemo ? 'Uploading…' : 'Upload'}</span>
                </button>
              </div>
            </div>
          </section>
        ) : segments.length === 0 ? (
          <div className="empty-state">
            <span className="empty-state-logo" aria-hidden="true">
              <img src={facilitatorLogoUrl} alt="" width={34} height={34} />
            </span>
            <h2 className="empty-state-title">Listening…</h2>
            <p className="empty-state-desc">
              Transcript appears here in English and සිංහල.
            </p>
          </div>
        ) : (
          segments.map((segment) => {
            const isLocal = segment.track === 'local';
            return (
              <article
                key={segment.id}
                className={`transcript-card${isLocal ? ' transcript-card--local' : ''}`}
              >
                <div className="transcript-card-meta">
                  <div className="speaker-identity">
                    <span className="speaker-avatar" aria-hidden="true">
                      {getInitials(segment.speaker)}
                    </span>
                    <span className="speaker-name">
                      {segment.speaker}
                      {isLocal && segment.speaker.toLowerCase() !== 'you' ? ' (You)' : ''}
                    </span>
                  </div>
                  <time className="transcript-time">{formatTimestamp(segment.timestamp_sec)}</time>
                </div>

                <p className="transcript-text">{segment.text}</p>

                {segment.is_overlap && (
                  <span className="overlap-note">
                    <OverlapIcon size={13} />
                    <span>
                      Overlap
                      {segment.overlap_speakers.length > 0
                        ? ` · ${segment.overlap_speakers.join(' + ')}`
                        : ''}
                    </span>
                  </span>
                )}
              </article>
            );
          })
        )}

        <div ref={bottomRef} />
      </div>
    </div>
  );
}
