import { memo, type ReactElement } from 'react';
import { ChatIcon, ChecklistIcon, LiveVoiceIcon, LockIcon, TranscriptIcon } from './Icons';

export type ActiveTab = 'transcript' | 'facilitator' | 'ask';

interface TabSwitcherProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  hasStartedFacilitator: boolean;
  showFinalTranscript: boolean;
  transcriptCount: number;
  actionItemCount: number;
}

export const TabSwitcher = memo(function TabSwitcher({
  activeTab,
  onSelectTab,
  hasStartedFacilitator,
  showFinalTranscript,
  transcriptCount,
  actionItemCount,
}: TabSwitcherProps): ReactElement {
  return (
    <div className="m3-tabs-wrap">
      <nav className="m3-tabs" role="tablist" aria-label="Facilitator views">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'transcript'}
          className={`m3-tab${activeTab === 'transcript' ? ' m3-tab--active' : ''}`}
          onClick={() => onSelectTab('transcript')}
        >
          {showFinalTranscript ? <TranscriptIcon size={15} /> : <LiveVoiceIcon size={15} />}
          <span>{showFinalTranscript ? 'Transcript' : 'Live'}</span>
          {showFinalTranscript && transcriptCount > 0 && (
            <span className="tab-badge">{transcriptCount}</span>
          )}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'facilitator'}
          className={`m3-tab${activeTab === 'facilitator' ? ' m3-tab--active' : ''}${
            !hasStartedFacilitator ? ' m3-tab--locked' : ''
          }`}
          onClick={() => onSelectTab('facilitator')}
        >
          {hasStartedFacilitator ? <ChecklistIcon size={15} /> : <LockIcon size={13} />}
          <span>Facilitator</span>
          {actionItemCount > 0 && <span className="tab-badge">{actionItemCount}</span>}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'ask'}
          className={`m3-tab${activeTab === 'ask' ? ' m3-tab--active' : ''}${
            !hasStartedFacilitator ? ' m3-tab--locked' : ''
          }`}
          onClick={() => onSelectTab('ask')}
        >
          {hasStartedFacilitator ? <ChatIcon size={15} /> : <LockIcon size={13} />}
          <span>Ask Meeting</span>
        </button>
      </nav>
    </div>
  );
});
