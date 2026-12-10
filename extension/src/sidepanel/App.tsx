import { useCallback, useMemo, useRef, useState, type ReactElement } from 'react';
import type { AskCitation } from '../shared/messages';
import { AskMeetingTab } from './components/AskMeetingTab';
import { BottomActionDock } from './components/BottomActionDock';
import { FacilitatorTab } from './components/FacilitatorTab';
import { Snackbar } from './components/Snackbar';
import { TabSwitcher, type ActiveTab } from './components/TabSwitcher';
import { TopAppBar } from './components/TopAppBar';
import { TranscriptTab } from './components/TranscriptTab';
import { TransitionBanner } from './components/TransitionBanner';
import { useBackendHealth } from './hooks/useBackendHealth';
import { useFacilitatorPulse } from './hooks/useFacilitatorPulse';
import { useLocalMicMeter } from './hooks/useLocalMicMeter';
import { useMeetingSession } from './hooks/useMeetingSession';
import { useMicPermission } from './hooks/useMicPermission';
import { useReportExports } from './hooks/useReportExports';
import { useSidePanelPreferences } from './hooks/useSidePanelPreferences';
import { useSnackbar } from './hooks/useSnackbar';
import { useSpeakerTalkTime } from './hooks/useSpeakerTalkTime';
import { mergeUniqueSpeakers } from './utils/speakerUtils';

export default function App(): ReactElement {
  const [activeTab, setActiveTab] = useState<ActiveTab>('transcript');
  const [highlightedCitation, setHighlightedCitation] = useState<{
    citation: AskCitation;
    nonce: number;
  } | null>(null);

  const { snackbar, showSnackbar, dismissSnackbar } = useSnackbar();
  const {
    theme,
    toggleTheme,
    noiseReductionEnabled,
    toggleNoiseReduction,
    insightLanguage,
    setInsightLanguage,
  } = useSidePanelPreferences();
  const { backendOnline, checkHealth } = useBackendHealth();
  const { micPermission, ensureMicPermission, requestMicPermission, markMicGranted } =
    useMicPermission(showSnackbar);

  const resetTrackersRef = useRef<() => void>(() => {});
  const handleResetSessionTracking = useCallback(() => {
    resetTrackersRef.current();
    setHighlightedCitation(null);
  }, []);
  const handleSessionStarted = useCallback(() => setActiveTab('transcript'), []);
  const handleSessionFinalized = useCallback(() => setActiveTab('facilitator'), []);

  const {
    state: session,
    setMeetingTitle,
    setKeywordsInput,
    addAgendaTopic,
    removeAgendaTopic,
    toggleAgendaCovered,
    applyPulse,
    startOrStopRecording,
    uploadDemoAudio,
    askQuestion,
  } = useMeetingSession({
    insightLanguage,
    noiseReductionEnabled,
    ensureMicPermission,
    markMicGranted,
    checkBackendHealth: checkHealth,
    showSnackbar,
    onSessionStarted: handleSessionStarted,
    onSessionFinalized: handleSessionFinalized,
    onResetSessionTracking: handleResetSessionTracking,
  });

  const { isRefreshingPulse, nextPulseAtMs, refreshPulse, resetPulseTracking } =
    useFacilitatorPulse({
      sessionId: session.sessionId,
      recordingState: session.recordingState,
      transcriptRevision: session.finalizedCaptionRevision,
      insightLanguage,
      onPulseReceived: applyPulse,
      showSnackbar,
    });

  const isStoppingOrFinalizing =
    session.recordingState === 'stopping' || session.recordingState === 'finalizing';
  const shouldMonitorLocalMic =
    micPermission === 'granted' &&
    !isStoppingOrFinalizing &&
    (session.isOnMeetTab || session.recordingState === 'recording') &&
    !session.localUserMuted;
  const micMeter = useLocalMicMeter(shouldMonitorLocalMic, noiseReductionEnabled);

  const effectiveActiveSpeakers = useMemo(() => {
    if (isStoppingOrFinalizing) return [];
    const localKey = session.localSpeakerName.trim().toLowerCase();
    const filteredDom = session.localUserMuted
      ? session.activeSpeakers.filter((name) => {
          const lower = name.trim().toLowerCase();
          return lower !== localKey && lower !== 'you';
        })
      : session.activeSpeakers;

    if (!session.localUserMuted && micMeter.isSpeaking) {
      return mergeUniqueSpeakers(filteredDom, [session.localSpeakerName]);
    }
    return filteredDom;
  }, [
    isStoppingOrFinalizing,
    micMeter.isSpeaking,
    session.activeSpeakers,
    session.localSpeakerName,
    session.localUserMuted,
  ]);

  const { speakerTalkTimeSec, resetTalkTime } = useSpeakerTalkTime(
    session.recordingState,
    effectiveActiveSpeakers,
    session.segments,
  );

  resetTrackersRef.current = () => {
    resetPulseTracking();
    resetTalkTime();
  };

  const effectiveIsOverlap = session.isLiveOverlap || effectiveActiveSpeakers.length > 1;

  const effectiveMutedSpeakers = useMemo(() => {
    const localKey = session.localSpeakerName.trim().toLowerCase();
    const filtered = session.mutedSpeakers.filter((name) => {
      const key = name.trim().toLowerCase();
      if (!session.localUserMuted && (key === localKey || key === 'you')) {
        return false;
      }
      return !effectiveActiveSpeakers.some((s) => s.trim().toLowerCase() === key);
    });
    return session.localUserMuted
      ? mergeUniqueSpeakers(filtered, [session.localSpeakerName])
      : filtered;
  }, [
    effectiveActiveSpeakers,
    session.localSpeakerName,
    session.localUserMuted,
    session.mutedSpeakers,
  ]);

  const allDetectedSpeakers = useMemo(() => {
    const isGenericSpeaker = (name: string): boolean =>
      /^(remote|unknown|speaker\s+\d+)$/i.test(name.trim());

    const transcriptSpeakers: string[] = [];
    for (const seg of session.segments) {
      if (seg.overlap_speakers.length > 0) {
        for (const name of seg.overlap_speakers) {
          if (!isGenericSpeaker(name)) transcriptSpeakers.push(name);
        }
      } else if (seg.speaker && !seg.speaker.includes(' + ') && !isGenericSpeaker(seg.speaker)) {
        transcriptSpeakers.push(seg.speaker);
      }
    }
    return mergeUniqueSpeakers(
      session.detectedSpeakers.filter((name) => !isGenericSpeaker(name)),
      effectiveActiveSpeakers.filter((name) => !isGenericSpeaker(name)),
      transcriptSpeakers,
    );
  }, [effectiveActiveSpeakers, session.detectedSpeakers, session.segments]);

  const { copyMarkdown, copyFollowUpEmail, downloadMarkdown } = useReportExports({
    meetingTitle: session.meetingTitle,
    pulse: session.pulse,
    agendaItems: session.agendaItems,
    segments: session.segments,
    finalReport: session.finalReport,
    showSnackbar,
  });

  const showFinalTranscript =
    !isStoppingOrFinalizing &&
    session.recordingState === 'idle' &&
    !session.isUploadingDemo &&
    session.segments.length > 0;

  const handleSelectCitation = useCallback(
    (citation: AskCitation) => {
      if (!showFinalTranscript) {
        showSnackbar('Full transcript will appear once the meeting ends.');
        return;
      }
      setHighlightedCitation({ citation, nonce: Date.now() });
      setActiveTab('transcript');
    },
    [showFinalTranscript, showSnackbar],
  );

  const handleEnableMic = useCallback(() => {
    void requestMicPermission();
  }, [requestMicPermission]);

  const handleManualRefreshPulse = useCallback(() => {
    void refreshPulse(false);
  }, [refreshPulse]);

  const handleStartOrStopClick = useCallback(() => {
    void startOrStopRecording();
  }, [startOrStopRecording]);

  const handleDemoFile = useCallback(
    (file: File) => {
      void uploadDemoAudio(file);
    },
    [uploadDemoAudio],
  );

  const handleCopyMarkdown = useCallback(() => {
    void copyMarkdown();
  }, [copyMarkdown]);

  const handleCopyEmail = useCallback(() => {
    void copyFollowUpEmail();
  }, [copyFollowUpEmail]);

  const hasExportableContent = Boolean(
    session.finalReport || session.pulse || session.segments.length > 0,
  );
  const hasStartedFacilitator =
    session.recordingState !== 'idle' || Boolean(session.sessionId) || session.isUploadingDemo;

  return (
    <div className="app-shell">
      <TopAppBar
        theme={theme}
        onToggleTheme={toggleTheme}
        recordingState={session.isUploadingDemo ? 'finalizing' : session.recordingState}
        startedAtMs={session.startedAtMs}
        backendOnline={backendOnline}
      />

      <TabSwitcher
        activeTab={activeTab}
        onSelectTab={setActiveTab}
        hasStartedFacilitator={hasStartedFacilitator}
        showFinalTranscript={showFinalTranscript}
        transcriptCount={session.segments.length}
        actionItemCount={session.pulse?.action_items.length ?? 0}
      />

      <TransitionBanner
        recordingState={session.recordingState}
        finalizationStage={session.finalizationStage}
        finalizationDetail={session.finalizationDetail}
        isUploadingDemo={session.isUploadingDemo}
      />

      <main className="panel-main">
        {activeTab === 'transcript' && (
          <TranscriptTab
            segments={session.segments}
            liveSegments={session.liveSegments}
            activeSpeakers={effectiveActiveSpeakers}
            detectedSpeakers={allDetectedSpeakers}
            mutedSpeakers={effectiveMutedSpeakers}
            speakerTalkTimeSec={speakerTalkTimeSec}
            highlightedCitation={highlightedCitation}
            localSpeakerName={session.localSpeakerName}
            localUserMuted={session.localUserMuted}
            micMeter={micMeter}
            captionState={session.captionState}
            isLiveOverlap={effectiveIsOverlap}
            isRecording={session.recordingState === 'recording'}
            isStoppingOrFinalizing={isStoppingOrFinalizing}
            isOnMeetTab={session.isOnMeetTab}
            micPermission={micPermission}
            onEnableMic={handleEnableMic}
            isUploadingDemo={session.isUploadingDemo}
            insightLanguage={insightLanguage}
            onChangeInsightLanguage={setInsightLanguage}
            noiseReductionEnabled={noiseReductionEnabled}
            onToggleNoiseReduction={toggleNoiseReduction}
            meetingTitle={session.meetingTitle}
            onChangeTitle={setMeetingTitle}
            agendaTopics={session.agendaTopics}
            onAddAgendaTopic={addAgendaTopic}
            onRemoveAgendaTopic={removeAgendaTopic}
            keywordsInput={session.keywordsInput}
            onChangeKeywordsInput={setKeywordsInput}
          />
        )}

        {activeTab === 'facilitator' && (
          <FacilitatorTab
            pulse={session.pulse}
            finalReport={session.finalReport}
            agendaItems={session.agendaItems}
            insightLanguage={insightLanguage}
            onChangeInsightLanguage={setInsightLanguage}
            onToggleAgendaCovered={toggleAgendaCovered}
            onRefreshPulse={handleManualRefreshPulse}
            isRefreshingPulse={isRefreshingPulse}
            isRecording={session.recordingState === 'recording'}
            nextPulseAtMs={nextPulseAtMs}
            lastPulseAtMs={session.lastPulseAtMs}
            canRefresh={Boolean(session.sessionId && session.segments.length > 0)}
            onCopyMarkdown={handleCopyMarkdown}
            onCopyFollowUpEmail={handleCopyEmail}
            onDownloadMarkdown={downloadMarkdown}
            hasExportableContent={hasExportableContent}
            isLocked={!hasStartedFacilitator}
          />
        )}

        {activeTab === 'ask' && (
          <AskMeetingTab
            messages={session.chatMessages}
            onAskQuestion={askQuestion}
            onSelectCitation={handleSelectCitation}
            isAsking={session.isAsking}
            hasTranscript={Boolean(session.sessionId && session.segments.length > 0)}
            isLocked={!hasStartedFacilitator}
          />
        )}
      </main>

      <BottomActionDock
        recordingState={session.recordingState}
        isUploadingDemo={session.isUploadingDemo}
        onStartOrStop={handleStartOrStopClick}
        onDemoFileSelected={handleDemoFile}
      />

      <Snackbar notice={snackbar} onDismiss={dismissSnackbar} />
    </div>
  );
}
