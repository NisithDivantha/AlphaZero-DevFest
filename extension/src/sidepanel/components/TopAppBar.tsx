import { memo, useEffect, useState, type ReactElement } from 'react';
import facilitatorLogoUrl from '../../assets/facilitator-logo.svg';
import type { RecordingState } from '../../shared/messages';
import { CloseIcon, DarkModeIcon, LightModeIcon } from './Icons';

interface TopAppBarProps {
  theme: 'dark' | 'light';
  onToggleTheme: () => void;
  recordingState: RecordingState;
  startedAtMs: number | null;
  backendOnline: boolean;
}

function formatTimer(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export const TopAppBar = memo(function TopAppBar({
  theme,
  onToggleTheme,
  recordingState,
  startedAtMs,
  backendOnline,
}: TopAppBarProps): ReactElement {
  const [elapsedSec, setElapsedSec] = useState(0);

  // Isolated 1-second timer so only TopAppBar re-renders while ticking
  useEffect(() => {
    if (recordingState !== 'recording' || !startedAtMs) {
      if (recordingState === 'idle') setElapsedSec(0);
      return;
    }
    const updateElapsed = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)));
    };
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [recordingState, startedAtMs]);

  return (
    <header className="top-app-bar">
      <div className="top-app-bar-row">
        <div className="brand-group">
          <span className="brand-icon-badge" aria-hidden="true">
            <img src={facilitatorLogoUrl} alt="" width={34} height={34} className="brand-logo" />
          </span>
          <h1 className="brand-title">Meet AI Facilitator</h1>
        </div>

        <div className="top-controls">
          {recordingState === 'recording' && (
            <span className="live-indicator-chip" role="status" aria-live="polite">
              <span className="pulsing-dot" aria-hidden="true" />
              <span>{formatTimer(elapsedSec)}</span>
            </span>
          )}
          {(recordingState === 'starting' ||
            recordingState === 'stopping' ||
            recordingState === 'finalizing') && (
            <span
              className="live-indicator-chip live-indicator-chip--processing"
              role="status"
              aria-live="polite"
            >
              {recordingState === 'finalizing'
                ? 'Finalizing…'
                : recordingState === 'stopping'
                  ? 'Stopping…'
                  : 'Starting…'}
            </span>
          )}
          {recordingState === 'idle' && !backendOnline && (
            <span
              className="live-indicator-chip live-indicator-chip--offline"
              title="FastAPI backend at localhost:8000 is not responding"
            >
              Offline
            </span>
          )}

          <button
            type="button"
            className="icon-btn"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
            title={theme === 'dark' ? 'Switch to Light theme' : 'Switch to Dark theme'}
          >
            {theme === 'dark' ? <LightModeIcon size={19} /> : <DarkModeIcon size={19} />}
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={() => window.close()}
            aria-label="Close side panel"
            title="Close panel"
          >
            <CloseIcon size={18} />
          </button>
        </div>
      </div>
    </header>
  );
});
