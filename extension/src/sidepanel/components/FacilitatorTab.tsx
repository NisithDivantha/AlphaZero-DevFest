import type { ReactElement } from 'react';
import type { AgendaItem, FacilitatorPulse, FinalMeetingReport } from '../../shared/messages';
import {
  CheckCircleIcon,
  ChecklistIcon,
  CopyIcon,
  DownloadIcon,
  HelpOutlineIcon,
  MailIcon,
  RefreshIcon,
  SparklesIcon,
} from './Icons';

interface FacilitatorTabProps {
  pulse: FacilitatorPulse | null;
  finalReport: FinalMeetingReport | null;
  agendaItems: AgendaItem[];
  onToggleAgendaCovered: (id: string) => void;
  onRefreshPulse: () => void;
  isRefreshingPulse: boolean;
  canRefresh: boolean;
  onCopyMarkdown: () => void;
  onCopyFollowUpEmail: () => void;
  onDownloadMarkdown: () => void;
  hasExportableContent: boolean;
}

export function FacilitatorTab({
  pulse,
  finalReport,
  agendaItems,
  onToggleAgendaCovered,
  onRefreshPulse,
  isRefreshingPulse,
  canRefresh,
  onCopyMarkdown,
  onCopyFollowUpEmail,
  onDownloadMarkdown,
  hasExportableContent,
}: FacilitatorTabProps): ReactElement {
  const effectiveAgenda =
    pulse && pulse.agenda_updates.length > 0 ? pulse.agenda_updates : agendaItems;

  return (
    <div className="tab-panel" role="tabpanel" aria-label="Facilitator insights">
      <div className="scroll-content">
        <div className="facilitator-toolbar">
          <span className="language-mix-chip">
            <SparklesIcon size={14} />
            <span>{pulse?.language_mix ?? 'Auto-refreshes every 60s'}</span>
          </span>
          <button
            type="button"
            className="m3-btn m3-btn--tonal m3-btn--compact"
            onClick={onRefreshPulse}
            disabled={!canRefresh || isRefreshingPulse}
          >
            <RefreshIcon size={15} />
            <span>{isRefreshingPulse ? 'Updating…' : 'Refresh Pulse'}</span>
          </button>
        </div>

        {!pulse && effectiveAgenda.length === 0 ? (
          <div className="empty-state">
            <span className="empty-state-icon" aria-hidden="true">
              <ChecklistIcon size={22} />
            </span>
            <h2 className="empty-state-title">Facilitator Pulse</h2>
            <p className="empty-state-desc">
              Live agenda tracking, decisions, open questions, and action items will appear here
              automatically once speech is transcribed.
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
                    <span>Agenda Tracker</span>
                  </h2>
                  <span className="status-badge status-badge--neutral">
                    {effectiveAgenda.filter((item) => item.covered).length}/{effectiveAgenda.length}{' '}
                    covered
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
                <span className="status-badge status-badge--decision">
                  {pulse?.decisions.length ?? 0} resolved
                </span>
              </div>
              {pulse && pulse.decisions.length > 0 ? (
                <ul className="bullet-list">
                  {pulse.decisions.map((decision, idx) => (
                    <li key={`dec-${idx}`}>{decision}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-note">No formal decisions captured yet.</p>
              )}
            </section>

            {/* Open Questions */}
            <section className="m3-card" aria-label="Open questions">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <HelpOutlineIcon size={17} />
                  <span>Open Questions</span>
                </h2>
                <span className="status-badge status-badge--question">
                  {pulse?.open_questions.length ?? 0} open
                </span>
              </div>
              {pulse && pulse.open_questions.length > 0 ? (
                <ul className="bullet-list">
                  {pulse.open_questions.map((question, idx) => (
                    <li key={`q-${idx}`}>{question}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-note">No unresolved open questions.</p>
              )}
            </section>

            {/* Action Items */}
            <section className="m3-card" aria-label="Action items">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <SparklesIcon size={17} />
                  <span>Action Items</span>
                </h2>
                <span className="status-badge status-badge--neutral">
                  {pulse?.action_items.length ?? 0}
                </span>
              </div>
              {pulse && pulse.action_items.length > 0 ? (
                <div className="action-item-list">
                  {pulse.action_items.map((item, idx) => (
                    <div key={`act-${idx}`} className="action-item-row">
                      <p className="action-item-task">{item.task}</p>
                      <div className="assist-chip-row">
                        <span className="m3-assist-chip">Owner: {item.owner}</span>
                        <span className="m3-assist-chip">
                          Due: {item.deadline ? item.deadline : 'TBD'}
                        </span>
                        <span className="m3-assist-chip">{item.status}</span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-note">No action items extracted yet.</p>
              )}
            </section>

            {/* Executive Summary */}
            <section className="m3-card" aria-label="Executive summary">
              <div className="m3-card-header">
                <h2 className="m3-card-title">
                  <span>Executive Summary</span>
                </h2>
              </div>
              {pulse && pulse.executive_summary.length > 0 ? (
                <ul className="bullet-list">
                  {pulse.executive_summary.map((point, idx) => (
                    <li key={`sum-${idx}`}>{point}</li>
                  ))}
                </ul>
              ) : (
                <p className="muted-note">Summary bullets will populate on the next pulse.</p>
              )}
            </section>

            {/* Follow-up Email Preview (when finalized) */}
            {finalReport?.follow_up_email && (
              <section className="m3-card" aria-label="Follow-up email preview">
                <div className="m3-card-header">
                  <h2 className="m3-card-title">
                    <MailIcon size={17} />
                    <span>Follow-up Email Draft</span>
                  </h2>
                  <span className="status-badge status-badge--decision">Finalized</span>
                </div>
                <pre className="email-preview">{finalReport.follow_up_email}</pre>
              </section>
            )}
          </>
        )}
      </div>

      {/* Sticky Bottom Export Bar */}
      <footer className="sticky-export-bar" aria-label="Export meeting insights">
        <button
          type="button"
          className="m3-btn m3-btn--outlined m3-btn--compact"
          onClick={onCopyMarkdown}
          disabled={!hasExportableContent}
          title="Copy full Markdown report"
        >
          <CopyIcon size={15} />
          <span>Markdown</span>
        </button>
        <button
          type="button"
          className="m3-btn m3-btn--outlined m3-btn--compact"
          onClick={onCopyFollowUpEmail}
          disabled={!hasExportableContent}
          title="Copy follow-up email draft"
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
