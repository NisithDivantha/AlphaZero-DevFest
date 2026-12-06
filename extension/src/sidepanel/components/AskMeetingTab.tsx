import { useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import type { AskCitation } from '../../shared/messages';
import { ChatIcon, LockIcon, SendIcon } from './Icons';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  citations?: AskCitation[];
  languageDetected?: string;
}

interface AskMeetingTabProps {
  messages: ChatMessage[];
  onAskQuestion: (question: string) => Promise<void>;
  onSelectCitation: (citation: AskCitation) => void;
  isAsking: boolean;
  hasTranscript: boolean;
  isLocked: boolean;
}

const QUICK_PROMPTS = [
  'Catch me up',
  'What decisions were made?',
  'Action items monawada?',
  'අපි මීළඟට මොනවද කරන්නේ?',
];

function formatCitationTime(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function AskMeetingTab({
  messages,
  onAskQuestion,
  onSelectCitation,
  isAsking,
  hasTranscript,
  isLocked,
}: AskMeetingTabProps): ReactElement {
  const [input, setInput] = useState('');
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, isAsking]);

  const submitQuestion = async (question: string) => {
    const trimmed = question.trim();
    if (!trimmed || isAsking) return;
    setInput('');
    await onAskQuestion(trimmed);
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitQuestion(input);
  };

  if (isLocked) {
    return (
      <div className="tab-panel" role="tabpanel" aria-label="Ask meeting">
        <div className="scroll-content scroll-content--centered">
          <div className="empty-state">
            <span className="empty-state-icon" aria-hidden="true">
              <LockIcon size={20} />
            </span>
            <h2 className="empty-state-title">Start Facilitator to Ask</h2>
            <p className="empty-state-desc">
              Start Facilitator below to ask questions about this meeting in English, සිංහල, or
              Singlish.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="tab-panel" role="tabpanel" aria-label="Ask meeting">
      <div className="quick-prompts" aria-label="Suggested quick prompts">
        {QUICK_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            className="quick-chip"
            disabled={isAsking || !hasTranscript}
            onClick={() => void submitQuestion(prompt)}
          >
            {prompt}
          </button>
        ))}
      </div>

      <div className="scroll-content">
        {messages.length === 0 ? (
          <div className="empty-state">
            <span className="empty-state-icon" aria-hidden="true">
              <ChatIcon size={22} />
            </span>
            <h2 className="empty-state-title">Ask This Meeting</h2>
            <p className="empty-state-desc">
              Ask in English, සිංහල, or Singlish.
            </p>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`chat-bubble ${
                msg.role === 'user' ? 'chat-bubble--user' : 'chat-bubble--assistant'
              }`}
            >
              <div>{msg.text}</div>

              {msg.role === 'assistant' && msg.citations && msg.citations.length > 0 && (
                <div className="citation-list">
                  {msg.citations.map((cit, index) => (
                    <button
                      key={`${msg.id}-cit-${index}`}
                      type="button"
                      className="citation-item citation-item--clickable"
                      onClick={() => onSelectCitation(cit)}
                      title={`Jump to ${cit.speaker} at ${formatCitationTime(cit.timestamp_sec)} in Transcript`}
                    >
                      <span className="citation-header">
                        <strong>
                          [{formatCitationTime(cit.timestamp_sec)}] {cit.speaker}
                        </strong>
                        <span className="citation-jump-hint">View ↗</span>
                      </span>
                      <span className="citation-excerpt">&ldquo;{cit.excerpt}&rdquo;</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))
        )}

        {isAsking && (
          <div className="chat-bubble chat-bubble--assistant">
            <span className="muted-note">Searching transcript &amp; decisions…</span>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <form className="ask-composer" onSubmit={handleSubmit}>
        <input
          type="text"
          className="ask-input"
          placeholder={
            hasTranscript
              ? 'Ask in English, සිංහල, or Singlish…'
              : 'Record or upload audio to ask questions…'
          }
          value={input}
          disabled={!hasTranscript || isAsking}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          type="submit"
          className="m3-btn m3-btn--filled"
          style={{ flex: '0 0 auto', width: '40px', padding: 0 }}
          disabled={!hasTranscript || isAsking || !input.trim()}
          aria-label="Send question"
        >
          <SendIcon size={17} />
        </button>
      </form>
    </div>
  );
}
