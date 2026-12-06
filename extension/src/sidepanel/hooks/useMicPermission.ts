import { useCallback, useEffect, useState } from 'react';
import type { ShowSnackbarFn } from './useSnackbar';

export type MicPermissionState = 'granted' | 'prompt' | 'denied';

export function useMicPermission(showSnackbar: ShowSnackbarFn) {
  const [micPermission, setMicPermission] = useState<MicPermissionState>('prompt');

  const refreshMicPermissionState = useCallback(async (): Promise<MicPermissionState> => {
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      const mapped: MicPermissionState =
        status.state === 'granted' || status.state === 'denied' ? status.state : 'prompt';
      setMicPermission(mapped);
      return mapped;
    } catch {
      return 'prompt';
    }
  }, []);

  useEffect(() => {
    void refreshMicPermissionState();
  }, [refreshMicPermissionState]);

  const openMicPermissionTab = useCallback(async () => {
    const baseUrl = chrome.runtime.getURL('src/permissions/micPermission.html');
    let returnTab: chrome.tabs.Tab | undefined;

    try {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      returnTab = activeTab;
      if (!returnTab) {
        const [lastFocusedTab] = await chrome.tabs.query({
          active: true,
          lastFocusedWindow: true,
        });
        returnTab = lastFocusedTab;
      }
    } catch {
      // Fall back to opening the permission tab without opener context
    }

    if (returnTab?.url?.startsWith(baseUrl)) {
      showSnackbar('Click "Allow" in this tab to enable your local microphone.');
      return;
    }

    const targetUrl = new URL(baseUrl);
    if (returnTab?.id !== undefined) {
      targetUrl.searchParams.set('returnTabId', String(returnTab.id));
    }
    if (returnTab?.windowId !== undefined) {
      targetUrl.searchParams.set('returnWindowId', String(returnTab.windowId));
    }

    const createProperties: chrome.tabs.CreateProperties = {
      url: targetUrl.toString(),
      active: true,
    };
    if (returnTab?.windowId !== undefined) {
      createProperties.windowId = returnTab.windowId;
    }
    if (returnTab?.id !== undefined) {
      createProperties.openerTabId = returnTab.id;
    }
    if (returnTab?.index !== undefined) {
      createProperties.index = returnTab.index + 1;
    }

    await chrome.tabs.create(createProperties);
    showSnackbar('Click "Allow" in the opened tab to enable your local microphone.');
  }, [showSnackbar]);

  const ensureMicPermission = useCallback(async (): Promise<boolean> => {
    const state = await refreshMicPermissionState();
    if (state === 'granted') {
      return true;
    }

    try {
      const probeStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of probeStream.getTracks()) {
        track.stop();
      }
      setMicPermission('granted');
      return true;
    } catch {
      await openMicPermissionTab();
      return false;
    }
  }, [openMicPermissionTab, refreshMicPermissionState]);

  const requestMicPermission = useCallback(async () => {
    const granted = await ensureMicPermission();
    if (granted) {
      showSnackbar('Microphone enabled! Your voice will be captured on its own local track.');
    }
  }, [ensureMicPermission, showSnackbar]);

  const markMicGranted = useCallback(() => {
    setMicPermission('granted');
  }, []);

  return {
    micPermission,
    ensureMicPermission,
    requestMicPermission,
    markMicGranted,
  };
}
