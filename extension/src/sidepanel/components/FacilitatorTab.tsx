import { useEffect, useState, type ReactElement } from 'react';
import type {
  AgendaItem,
  FacilitatorPulse,
  FinalMeetingReport,
  InsightLanguage,
} from '../../shared/messages';
import {
  CheckCircleIcon,
  ChecklistIcon,
  CopyIcon,
  DownloadIcon,
  HelpOutlineIcon,
  LockIcon,
  MailIcon,
  RefreshIcon,
  SparklesIcon,
} from './Icons';

const FACILITATOR_LANGUAGES: InsightLanguage[] = ['English', 'Sinhala'];

interface FacilitatorTabProps {
  pulse: FacilitatorPulse | null;
  finalReport: FinalMeetingReport | null;
  agendaItems: AgendaItem[];
  insightLanguage: InsightLanguage;
  onChangeInsightLanguage: (lang: InsightLanguage) => void;
  onToggleAgendaCovered: (id: string) => void;
  onRefreshPulse: () => void;
  isRefreshingPulse: boolean;
  isRecording: boolean;
  nextPulseAtMs: number | null;
  lastPulseAtMs: number | null;
  canRefresh: boolean;
  onCopyMarkdown: () => void;
  onCopyFollowUpEmail: () => void;
  onDownloadMarkdown: () => void;
  hasExportableContent: boolean;
  isLocked: boolean;
}

function formatPulseTime(ms: number): string {
  const date = new Date(ms);
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function FacilitatorTab({
  pulse,
  finalReport,
  agendaItems,
  insightLanguage,
  onChangeInsightLanguage,
  onToggleAgendaCovered,
  onRefreshPulse,
  isRefreshingPulse,
  isRecording,
  nextPulseAtMs,
  lastPulseAtMs,
  canRefresh,
  onCopyMarkdown,
  onCopyFollowUpEmail,
  onDownloadMarkdown,
  hasExportableContent,
  isLocked,
}: FacilitatorTabProps): ReactElement {
  const [nextPulseInSec, setNextPulseInSec] = useState<number | null>(null);

  // Isolated 1-second pulse countdown so only FacilitatorTab ticks while mounted
  useEffect(() => {
    if (!isRecording || !nextPulseAtMs) {
      setNextPulseInSec(null);
      return;
    }
    const updateCountdown = () => {
      setNextPulseInSec(Math.max(0, Math.ceil((nextPulseAtMs - Date.now()) / 1000)));
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(timer);
  }, [isRecording, nextPulseAtMs]);
  const effectiveAgenda =
    pulse && pulse.agenda_updates.length > 0 ? pulse.agenda_updates : agendaItems;

  if (isLocked) {
    return (
      <div className="tab-panel" role="tabpanel" aria-label="Facilitator insights">
        <div className="scroll-content scroll-content--centered">
          <div className="empty-state">
            <span className="empty-state-icon" aria-hidden="true">
              <LockIcon size={20} />
            </span>
            <h2 className="empty-state-title">Start Facilitator to Unlock</h2>
            <p className="empty-state-desc">
              Agenda tracking, decisions, and action items become available once Facilitator has
              started.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="tab-panel" role="tabpanel" aria-label="Facilitator insights">
      <div className="scroll-content">
        <div className="facilitator-toolbar">
          <div
            className="lang-segmented-pill"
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
                  insightLanguage === lang ? ' lang-pill-option--active' : ''
                }`}
                onClick={() => onChangeInsightLanguage(lang)}
              >
                {lang}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="m3-btn m3-btn--tonal m3-btn--compact"
            onClick={onRefreshPulse}
            disabled={!canRefresh || isRefreshingPulse}
          >
            <RefreshIcon size={15} />
            <span>{isRefreshingPulse ? 'Updating…' : 'Refresh'}</span>
          </button>
        </div>

        {(isRecording || finalReport || lastPulseAtMs) && (
          <div className="pulse-status-bar" role="status" aria-live="polite">
            <span
              className={`pulse-status-dot${
                isRefreshingPulse
                  ? ' pulse-status-dot--active'
                  : finalReport
                    ? ' pulse-status-dot--done'
                    : isRecording
                      ? ' pulse-status-dot--live'
                      : ''
              }`}
              aria-hidden="true"
            />
            <span className="pulse-status-text">
              {isRefreshingPulse
                ? 'Refreshing facilitator insights…'
                : finalReport
                  ? 'Finalized meeting report'
                  : isRecording
                    ? `60s auto-pulse${nextPulseInSec !== null ? ` · Next in ${nextPulseInSec}s` : ''}`
                    : 'Session paused'}
            </span>
            {lastPulseAtMs && !isRefreshingPulse && (
              <span className="pulse-status-time">Updated {formatPulseTime(lastPulseAtMs)}</span>
            )}
          </div>
        )}

        {!pulse && effectiveAgenda.length === 0 ? (
          <div className="empty-state">
            <span className="empty-state-icon" aria-hidden="true">
              <ChecklistIcon size={22} />
            </span>
            <h2 className="empty-state-title">No Insights Yet</h2>
            <p className="empty-state-desc">
              Decisions, agenda progress, and action items will appear here.
            </p>
          </div>
        ) : (
          <>
            {/* Agenda Tracker */}
            {effectiveAgenda.length > 0 && (
              <section className="m3-card" aria-label="Agenda tracker">
                <div className="m3-card-header">
                  <h2 className="m3-card-title">
                    <ChecklistIcon size={17} />
                    <span>Agenda</span>
                  </h2>
                  <span className="card-count">
                    {effectiveAgenda.filter((item) => item.covered).length}/{effectiveAgenda.length}
                  </span>
                </div>
                <div className="agenda-list">
                  {effectiveAgenda.map((item) => (
                    <label key={item.id} className="agenda-row">
                      <input
                        type="checkbox"
                        className="agenda-checkbox"
                        checked={item.covered}
                        onChange={() => onToggleAgendaCovered(item.id)}
                      />
                      <div>
                        <div
                          className={`agenda-topic${item.covered ? ' agenda-topic--covered' : ''}`}
                        >
                          {item.topic}
                        </div>
                        {item.notes && <p className="agenda-notes">{item.notes}</p>}
                      </div>
                    </label>
                  ))}
                </div>
              </section>
            )}

            {/* Decisions */}
            <section className="m3-card" aria-label="Decisions">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <CheckCircleIcon size={17} />
                  <span>Decisions</span>
                </h2>
                {(pulse?.decisions.length ?? 0) > 0 && (
                  <span className="card-count card-count--decision">{pulse?.decisions.length}</span>
                )}
              </div>
              {pulse && pulse.decisions.length > 0 ? (
                <ul className="bullet-list">
                  {pulse.decisions.map((decision, idx) => (
                    <li key={`dec-${idx}`}>{decision}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-note">None captured yet.</p>
              )}
            </section>

            {/* Open Questions */}
            <section className="m3-card" aria-label="Open questions">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <HelpOutlineIcon size={17} />
                  <span>Open Questions</span>
                </h2>
                {(pulse?.open_questions.length ?? 0) > 0 && (
                  <span className="card-count card-count--question">
                    {pulse?.open_questions.length}
                  </span>
                )}
              </div>
              {pulse && pulse.open_questions.length > 0 ? (
                <ul className="bullet-list">
                  {pulse.open_questions.map((question, idx) => (
                    <li key={`q-${idx}`}>{question}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-note">None open.</p>
              )}
            </section>

            {/* Action Items */}
            <section className="m3-card" aria-label="Action items">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <SparklesIcon size={17} />
                  <span>Action Items</span>
                </h2>
                {(pulse?.action_items.length ?? 0) > 0 && (
                  <span className="card-count">{pulse?.action_items.length}</span>
                )}
              </div>
              {pulse && pulse.action_items.length > 0 ? (
                <div className="action-item-list">
                  {pulse.action_items.map((item, idx) => {
                    const metaParts = [item.owner];
                    if (item.deadline) metaParts.push(`Due ${item.deadline}`);
                    if (item.status === 'done') metaParts.push('Done');
                    return (
                      <div key={`act-${idx}`} className="action-item-row">
                        <p className="action-item-task">{item.task}</p>
                        <span className="action-meta-line">{metaParts.join(' · ')}</span>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="muted-note">None yet.</p>
              )}
            </section>

            {/* Summary */}
            <section className="m3-card" aria-label="Summary">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <span>Summary</span>
                </h2>
              </div>
              {pulse && pulse.executive_summary.length > 0 ? (
                <ul className="bullet-list">
                  {pulse.executive_summary.map((point, idx) => (
                    <li key={`sum-${idx}`}>{point}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-note">Will populate on the next update.</p>
              )}
            </section>

            {/* Non-fatal problems from final transcription (e.g. skipped audio chunks) */}
            {finalReport?.warnings && finalReport.warnings.length > 0 && (
              <section className="m3-card transcript-warnings" role="status" aria-label="Transcript warnings">
                <div className="m3-card-header">
                  <h2 className="m3-card-title">
                    <span>Transcript notes</span>
                  </h2>
                </div>
                <ul>
                  {finalReport.warnings.map((warning, idx) => (
                    <li key={`warn-${idx}`}>{warning}</li>
                  ))}
                </ul>
              </section>
            )}

            {/* Follow-up Email Draft (when finalized) */}
            {finalReport?.follow_up_email && (
              <section className="m3-card" aria-label="Follow-up email preview">
                <div className="m3-card-header">
                  <h2 className="m3-card-title">
                    <MailIcon size={17} />
                    <span>Follow-up Email</span>
                  </h2>
                </div>
                <pre className="email-preview">{finalReport.follow_up_email}</pre>
              </section>
            )}
          </>
        )}
      </div>

      {/* Export Bar */}
      <footer className="sticky-export-bar" aria-label="Export meeting insights">
        <button
          type="button"
          className="m3-btn m3-btn--outlined m3-btn--compact"
          onClick={onCopyMarkdown}
          disabled={!hasExportableContent}
          title="Copy Markdown report"
        >
          <CopyIcon size={15} />
          <span>Markdown</span>
        </button>
        <button
          type="button"
          className="m3-btn m3-btn--outlined m3-btn--compact"
          onClick={onCopyFollowUpEmail}
          disabled={!hasExportableContent}
          title="Copy follow-up email"
        >
          <MailIcon size={15} />
          <span>Email</span>
        </button>
        <button
          type="button"
          className="m3-btn m3-btn--tonal m3-btn--compact"
          onClick={onDownloadMarkdown}
          disabled={!hasExportableContent}
          title="Download .md report"
        >
          <DownloadIcon size={15} />
          <span>.md</span>
        </button>
      </footer>
    </div>
  );
}
