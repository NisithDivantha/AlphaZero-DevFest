import { useEffect, useRef, type ReactElement } from 'react';
import type { TranscriptSegment } from '../../shared/messages';
import { OverlapIcon, TranscriptIcon } from './Icons';

interface TranscriptTabProps {
  segments: TranscriptSegment[];
  activeSpeakers: string[];
  isLiveOverlap: boolean;
  isRecording: boolean;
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
  isLiveOverlap,
  isRecording,
}: TranscriptTabProps): ReactElement {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [segments.length]);

  return (
    <div className="tab-panel" role="tabpanel" aria-label="Transcript">
      <div className="scroll-content">
        {isRecording && activeSpeakers.length > 0 && (
          <div
            className={`live-speaker-banner${
              isLiveOverlap ? ' live-speaker-banner--overlap' : ''
            }`}
            role="status"
            aria-live="polite"
          >
            <span>
              {isLiveOverlap ? 'Overlapping speech: ' : 'Speaking now: '}
              <strong>{activeSpeakers.join(', ')}</strong>
            </span>
            {isLiveOverlap && <OverlapIcon size={16} />}
          </div>
        )}

        {segments.length === 0 ? (
          <div className="empty-state">
            <span className="empty-state-icon" aria-hidden="true">
              <TranscriptIcon size={22} />
            </span>
            <h2 className="empty-state-title">
              {isRecording ? 'Listening to Google Meet…' : 'Ready to transcribe'}
            </h2>
            <p className="empty-state-desc">
              {isRecording
                ? 'Dual-stream 15-second bilingual chunks will appear here verbatim in English and සිංහල.'
                : 'Click Start Facilitator on a Google Meet tab, or Upload Demo Audio to test with a recording.'}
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
                  <span className="overlap-chip">
                    <OverlapIcon size={13} />
                    <span>
                      Overlap
                      {segment.overlap_speakers.length > 0
                        ? `: ${segment.overlap_speakers.join(' + ')}`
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
