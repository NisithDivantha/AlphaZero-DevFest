import { useCallback, useEffect, useState } from 'react';
import { checkBackendHealth, DEFAULT_API_BASE_URL } from '../api/client';

export function useBackendHealth(pollIntervalMs = 15_000) {
  const [backendOnline, setBackendOnline] = useState(true);

  const checkHealth = useCallback(async (): Promise<boolean> => {
    const ok = await checkBackendHealth(DEFAULT_API_BASE_URL);
    setBackendOnline(ok);
    return ok;
  }, []);

  useEffect(() => {
    let active = true;
    const poll = async () => {
      const ok = await checkBackendHealth(DEFAULT_API_BASE_URL);
      if (active) setBackendOnline(ok);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), pollIntervalMs);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [pollIntervalMs]);

  return { backendOnline, checkHealth };
}
