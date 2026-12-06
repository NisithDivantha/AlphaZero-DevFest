import { useState, type FormEvent, type ReactElement } from 'react';
import { AddIcon, ChevronDownIcon, ChevronUpIcon, CloseIcon, TuneIcon } from './Icons';

interface SetupDrawerProps {
  title: string;
  onChangeTitle: (next: string) => void;
  agendaTopics: string[];
  onAddAgendaTopic: (topic: string) => void;
  onRemoveAgendaTopic: (index: number) => void;
  keywordsInput: string;
  onChangeKeywordsInput: (next: string) => void;
  disabled?: boolean;
}

export function SetupDrawer({
  title,
  onChangeTitle,
  agendaTopics,
  onAddAgendaTopic,
  onRemoveAgendaTopic,
  keywordsInput,
  onChangeKeywordsInput,
  disabled = false,
}: SetupDrawerProps): ReactElement {
  const [isOpen, setIsOpen] = useState(false);
  const [draftTopic, setDraftTopic] = useState('');

  const keywordCount = keywordsInput
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean).length;

  const handleAddTopic = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = draftTopic.trim();
    if (!trimmed) return;
    onAddAgendaTopic(trimmed);
    setDraftTopic('');
  };

  return (
    <section className="setup-card" aria-label="Meeting setup">
      <button
        type="button"
        className="setup-card-header"
        onClick={() => setIsOpen((prev) => !prev)}
        aria-expanded={isOpen}
      >
        <span className="setup-header-left">
          <TuneIcon size={17} />
          <span>Meeting Setup</span>
          <span className="setup-count-pill">
            {agendaTopics.length} agenda · {keywordCount} keywords
          </span>
        </span>
        {isOpen ? <ChevronUpIcon size={19} /> : <ChevronDownIcon size={19} />}
      </button>

      {isOpen && (
        <div className="setup-card-body">
          <div className="field-group">
            <label className="field-label" htmlFor="meeting-title-input">
              Meeting title
            </label>
            <input
              id="meeting-title-input"
              type="text"
              className="m3-input"
              placeholder="e.g., DevFest Sprint Sync"
              value={title}
              disabled={disabled}
              onChange={(e) => onChangeTitle(e.target.value)}
            />
          </div>

          <div className="field-group">
            <label className="field-label" htmlFor="agenda-topic-input">
              Agenda items (auto-tracked by AI)
            </label>
            <form className="agenda-input-row" onSubmit={handleAddTopic}>
              <input
                id="agenda-topic-input"
                type="text"
                className="m3-input"
                placeholder="Add topic (e.g., Release timeline)"
                value={draftTopic}
                disabled={disabled}
                onChange={(e) => setDraftTopic(e.target.value)}
              />
              <button
                type="submit"
                className="m3-btn m3-btn--tonal m3-btn--compact"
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
              Keywords &amp; teammate names (comma-separated)
            </label>
            <input
              id="keywords-input"
              type="text"
              className="m3-input"
              placeholder="e.g., Kavindi, Kasun, Cloud Run, FastAPI, Colombo"
              value={keywordsInput}
              disabled={disabled}
              onChange={(e) => onChangeKeywordsInput(e.target.value)}
            />
          </div>
        </div>
      )}
    </section>
  );
}
