/**
 * One-time microphone permission bootstrap page.
 * Chrome suppresses getUserMedia permission prompts in offscreen documents and
 * some side panel contexts; granting permission once on this extension tab unlocks
 * microphone capture for the entire chrome-extension:// origin.
 */

const grantBtn = document.getElementById('grant-btn') as HTMLButtonElement | null;
const statusText = document.getElementById('status-text') as HTMLParagraphElement | null;

function parseTabIdParam(name: string): number | null {
  const raw = new URLSearchParams(window.location.search).get(name);
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

const returnTabId = parseTabIdParam('returnTabId');
const returnWindowId = parseTabIdParam('returnWindowId');

async function returnToPreviousTabAndClose(): Promise<void> {
  let currentTabId: number | undefined;
  try {
    const currentTab = await chrome.tabs.getCurrent();
    currentTabId = currentTab?.id;
  } catch {
    // Ignore if tabs API is unavailable
  }

  if (returnWindowId !== null) {
    try {
      await chrome.windows.update(returnWindowId, { focused: true });
    } catch {
      // Original window may have been closed
    }
  }

  if (returnTabId !== null && returnTabId !== currentTabId) {
    try {
      await chrome.tabs.update(returnTabId, { active: true });
    } catch {
      // Original tab may have been closed; Chrome will fall back gracefully
    }
  }

  if (currentTabId !== undefined) {
    try {
      await chrome.tabs.remove(currentTabId);
      return;
    } catch {
      // Fall back to window.close()
    }
  }

  window.close();
}

async function requestMicrophone(): Promise<void> {
  if (!statusText) return;
  statusText.className = 'perm-status';
  statusText.textContent = 'Requesting microphone permission…';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }
    statusText.textContent = 'Microphone enabled! Returning to your previous tab…';
    void chrome.runtime.sendMessage({ type: 'MIC_PERMISSION_GRANTED' }).catch(() => {});
    window.setTimeout(() => {
      void returnToPreviousTabAndClose();
    }, 600);
  } catch (error) {
    statusText.className = 'perm-status perm-status--error';
    const msg =
      error instanceof Error
        ? error.message
        : 'Permission denied. Check Chrome site settings for this extension.';
    statusText.textContent = `Could not enable microphone: ${msg}`;
  }
}

grantBtn?.addEventListener('click', () => {
  void requestMicrophone();
});

// Auto-trigger prompt on page open so user only clicks Chrome's Allow dialog once
void requestMicrophone();
