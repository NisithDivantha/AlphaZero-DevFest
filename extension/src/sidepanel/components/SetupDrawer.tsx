import { useState, type FormEvent, type ReactElement } from 'react';
import { AddIcon, CheckCircleIcon, ChevronDownIcon, ChevronUpIcon, CloseIcon, TuneIcon } from './Icons';

interface SetupDrawerProps {
  title: string;
  onChangeTitle: (next: string) => void;
  agendaTopics: string[];
  onAddAgendaTopic: (topic: string) => void;
  onRemoveAgendaTopic: (index: number) => void;
  keywordsInput: string;
  onChangeKeywordsInput: (next: string) => void;
  noiseReductionEnabled: boolean;
  onToggleNoiseReduction: (enabled: boolean) => void;
  disabled?: boolean;
  variant?: 'embedded' | 'compact';
  stepNumber?: number;
}

export function SetupDrawer({
  title,
  onChangeTitle,
  agendaTopics,
  onAddAgendaTopic,
  onRemoveAgendaTopic,
  keywordsInput,
  onChangeKeywordsInput,
  noiseReductionEnabled,
  onToggleNoiseReduction,
  disabled = false,
  variant = 'compact',
  stepNumber = 2,
}: SetupDrawerProps): ReactElement {
  const [isOpen, setIsOpen] = useState(false);
  const [draftTopic, setDraftTopic] = useState('');

  const keywordCount = keywordsInput
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean).length;

  const isConfigured =
    agendaTopics.length > 0 ||
    keywordCount > 0 ||
    (title.trim().length > 0 && title.trim() !== 'Google Meet Session');

  const summaryParts: string[] = [];
  if (noiseReductionEnabled) summaryParts.push('Noise filter');
  if (agendaTopics.length > 0) summaryParts.push(`${agendaTopics.length} agenda`);
  if (keywordCount > 0) summaryParts.push(`${keywordCount} keywords`);
  const summaryText = summaryParts.join(' · ');

  const handleAddTopic = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draftTopic.trim();
    if (!trimmed) return;
    onAddAgendaTopic(trimmed);
    setDraftTopic('');
  };

  return (
    <section
      className={`setup-card${variant === 'embedded' ? ' setup-card--embedded' : ''}${
        isOpen ? ' setup-card--open' : ''
      }`}
      aria-label="Meeting setup"
    >
      <button
        type="button"
        className="setup-card-header"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
      >
        <span className="setup-header-left">
          {variant === 'embedded' ? (
            <span
              className={`step-badge${isConfigured ? ' step-badge--done' : ''}`}
              aria-hidden="true"
            >
              {isConfigured ? <CheckCircleIcon size={14} /> : stepNumber}
            </span>
          ) : (
            <span className="setup-icon-wrap" aria-hidden="true">
              <TuneIcon size={16} />
            </span>
          )}
          <span className="setup-header-title">Meeting Setup</span>
        </span>

        <span className="setup-header-right">
          {summaryText && <span className="setup-summary-text">{summaryText}</span>}
          <span className="setup-chevron" aria-hidden="true">
            {isOpen ? <ChevronUpIcon size={18} /> : <ChevronDownIcon size={18} />}
          </span>
        </span>
      </button>

      {isOpen && (
        <div className="setup-card-body">
          <div className="field-group">
            <label className="field-label" htmlFor="meeting-title-input">
              Title
            </label>
            <input
              id="meeting-title-input"
              type="text"
              className="m3-input"
              placeholder="DevFest Sprint Sync"
              value={title}
              disabled={disabled}
              onChange={(e) => onChangeTitle(e.target.value)}
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="agenda-topic-input">
              Agenda
            </label>
            <form className="agenda-input-row" onSubmit={handleAddTopic}>
              <input
                id="agenda-topic-input"
                type="text"
                className="m3-input"
                placeholder="Add agenda item"
                value={draftTopic}
                disabled={disabled}
                onChange={(e) => setDraftTopic(e.target.value)}
              />
              <button
                type="submit"
                className="m3-btn m3-btn--tonal m3-btn--compact m3-btn--icon-only"
                disabled={disabled || !draftTopic.trim()}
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
            <label className="field-label" htmlFor="keywords-input">
              Keywords
            </label>
            <input
              id="keywords-input"
              type="text"
              className="m3-input"
              placeholder="Kavindi, Cloud Run, FastAPI"
              value={keywordsInput}
              disabled={disabled}
              onChange={(e) => onChangeKeywordsInput(e.target.value)}
            />
          </div>

          <div className="setting-toggle-row">
            <div className="setting-toggle-copy">
              <span className="setting-toggle-title">Mic noise reduction</span>
              <span className="setting-toggle-desc">
                RNNoise neural filter for your local mic
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={noiseReductionEnabled}
              aria-label="Toggle microphone noise reduction"
              className={`m3-switch${noiseReductionEnabled ? ' m3-switch--on' : ''}`}
              disabled={disabled}
              onClick={() => onToggleNoiseReduction(!noiseReductionEnabled)}
            >
              <span className="m3-switch-thumb" />
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
