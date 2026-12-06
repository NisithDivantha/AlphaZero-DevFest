import type { ReactElement } from 'react';
import { CloseIcon } from './Icons';

export interface SnackbarNotice {
  id: number;
  message: string;
  variant?: 'default' | 'error';
}

interface SnackbarProps {
  notice: SnackbarNotice | null;
  onDismiss: () => void;
}

export function Snackbar({ notice, onDismiss }: SnackbarProps): ReactElement | null {
  if (!notice) return null;

  return (
    <div
      className={`m3-snackbar${notice.variant === 'error' ? ' m3-snackbar--error' : ''}`}
      role={notice.variant === 'error' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <span>{notice.message}</span>
      <button
        type="button"
        className="m3-snackbar-close"
        onClick={onDismiss}
        aria-label="Dismiss notification"
      >
        <CloseIcon size={16} />
      </button>
    </div>
  );
}
