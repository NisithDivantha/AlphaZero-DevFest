import { useCallback, useEffect, useState } from 'react';
import type { InsightLanguage } from '../../shared/messages';

export type ThemeMode = 'dark' | 'light';

const THEME_STORAGE_KEY = 'facilitatorTheme';
const NOISE_REDUCTION_STORAGE_KEY = 'facilitatorNoiseReduction';

export function useSidePanelPreferences() {
  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [noiseReductionEnabled, setNoiseReductionEnabled] = useState(true);
  const [insightLanguage, setInsightLanguage] = useState<InsightLanguage>('English');

  useEffect(() => {
    void (async () => {
      try {
        const stored = await chrome.storage.local.get([
          THEME_STORAGE_KEY,
          NOISE_REDUCTION_STORAGE_KEY,
        ]);
        const savedTheme = stored[THEME_STORAGE_KEY];
        if (savedTheme === 'light' || savedTheme === 'dark') {
          setTheme(savedTheme);
        }
        if (typeof stored[NOISE_REDUCTION_STORAGE_KEY] === 'boolean') {
          setNoiseReductionEnabled(stored[NOISE_REDUCTION_STORAGE_KEY]);
        }
      } catch {
        // Ignore storage unavailable outside extension context
      }
    })();
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try {
      void chrome.storage.local.set({ [THEME_STORAGE_KEY]: theme });
    } catch {
      // Ignore outside extension context
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const toggleNoiseReduction = useCallback((nextEnabled: boolean) => {
    setNoiseReductionEnabled(nextEnabled);
    try {
      void chrome.storage.local.set({ [NOISE_REDUCTION_STORAGE_KEY]: nextEnabled });
    } catch {
      // Ignore outside extension context
    }
    void chrome.runtime
      .sendMessage({
        type: 'SET_NOISE_REDUCTION',
        enabled: nextEnabled,
      })
      .catch(() => {});
  }, []);

  return {
    theme,
    toggleTheme,
    noiseReductionEnabled,
    toggleNoiseReduction,
    insightLanguage,
    setInsightLanguage,
  };
}
