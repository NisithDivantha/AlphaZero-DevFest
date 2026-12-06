import { memo, useRef, type ChangeEvent, type ReactElement } from 'react';
import type { RecordingState } from '../../shared/messages';
import { MicIcon, StopCircleIcon, UploadAudioIcon } from './Icons';

interface BottomActionDockProps {
  recordingState: RecordingState;
  isUploadingDemo: boolean;
  onStartOrStop: () => void;
  onDemoFileSelected: (file: File) => void;
}

export const BottomActionDock = memo(function BottomActionDock({
  recordingState,
  isUploadingDemo,
  onStartOrStop,
  onDemoFileSelected,
}: BottomActionDockProps): ReactElement {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isBusy =
    recordingState === 'starting' ||
    recordingState === 'stopping' ||
    recordingState === 'finalizing' ||
    isUploadingDemo;

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) onDemoFileSelected(file);
  };

  return (
    <footer className="bottom-action-dock" aria-label="Facilitator primary actions">
      <button
        type="button"
        className={`m3-btn m3-btn--dock-primary ${
          recordingState === 'recording' ? 'm3-btn--danger' : 'm3-btn--filled'
        }`}
        onClick={onStartOrStop}
        disabled={isBusy}
      >
        {recordingState === 'recording' ? (
          <>
            <StopCircleIcon size={18} />
            <span>Stop &amp; Finalize</span>
          </>
        ) : (
          <>
            <MicIcon size={18} />
            <span>
              {isUploadingDemo
                ? 'Analyzing audio…'
                : recordingState === 'finalizing'
                  ? 'Generating report…'
                  : recordingState === 'stopping'
                    ? 'Stopping capture…'
                    : recordingState === 'starting'
                      ? 'Starting…'
                      : 'Start Facilitator'}
            </span>
          </>
        )}
      </button>

      {recordingState === 'idle' && (
        <button
          type="button"
          className="m3-btn m3-btn--tonal m3-btn--dock-secondary"
          onClick={() => fileInputRef.current?.click()}
          disabled={isUploadingDemo}
          title="Upload demo audio (.mp3, .webm, .wav)"
          aria-label="Upload demo audio"
        >
          <UploadAudioIcon size={18} />
        </button>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="audio/*,.mp3,.webm,.wav,.m4a,.ogg"
        style={{ display: 'none' }}
        onChange={handleFileChange}
      />
    </footer>
  );
});
