import { memo, type ReactElement } from 'react';
import type { FinalizationStage, RecordingState } from '../../shared/messages';

interface TransitionBannerProps {
  recordingState: RecordingState;
  finalizationStage: FinalizationStage;
  finalizationDetail?: string | null;
  isUploadingDemo: boolean;
}

export const TransitionBanner = memo(function TransitionBanner({
  recordingState,
  finalizationStage,
  finalizationDetail,
  isUploadingDemo,
}: TransitionBannerProps): ReactElement | null {
  let status: { title: string; detail: string; step: string } | null = null;

  if (isUploadingDemo) {
    status = {
      title: 'Analyzing demo audio with Gemini…',
      detail: 'Generating transcript, facilitator insights, and follow-up email',
      step: 'Processing',
    };
  } else if (recordingState === 'starting') {
    status = {
      title: 'Starting Facilitator…',
      detail: 'Connecting tab audio, local microphone, and speaker observer',
      step: 'Connecting',
    };
  } else if (recordingState === 'stopping' || finalizationStage === 'stopping_audio') {
    status = {
      title: 'Stopping audio capture…',
      detail: 'Finishing pending clips before generating your report',
      step: 'Step 1 of 2',
    };
  } else if (recordingState === 'finalizing' || finalizationStage === 'generating_report') {
    status = {
      title: 'Generating final report with Gemini…',
      detail:
        finalizationDetail ?? 'Creating clean transcript, summary, action items & follow-up email',
      step: 'Step 2 of 2',
    };
  }

  if (!status) return null;

  return (
    <div className="status-transition-banner" role="status" aria-live="polite">
      <div className="status-transition-top">
        <span className="status-transition-title-wrap">
          <span className="typing-dots typing-dots--sm" aria-hidden="true">
            <span className="typing-dot" />
            <span className="typing-dot" />
            <span className="typing-dot" />
          </span>
          <span className="status-transition-title">{status.title}</span>
        </span>
        <span className="status-transition-step">{status.step}</span>
      </div>
      <p className="status-transition-detail">{status.detail}</p>
    </div>
  );
});
