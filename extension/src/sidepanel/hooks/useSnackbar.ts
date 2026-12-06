import { useCallback, useEffect, useRef, useState } from 'react';
import type { SnackbarNotice } from '../components/Snackbar';

export type ShowSnackbarFn = (message: string, variant?: 'default' | 'error') => void;

export function useSnackbar(autoHideMs = 4500) {
  const [snackbar, setSnackbar] = useState<SnackbarNotice | null>(null);
  const timerRef = useRef<number | null>(null);

  const dismissSnackbar = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setSnackbar(null);
  }, []);

  const showSnackbar: ShowSnackbarFn = useCallback(
    (message, variant = 'default') => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      setSnackbar({ id: Date.now(), message, variant });
      timerRef.current = window.setTimeout(() => {
        setSnackbar(null);
        timerRef.current = null;
      }, autoHideMs);
    },
    [autoHideMs],
  );

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  return { snackbar, showSnackbar, dismissSnackbar };
}
