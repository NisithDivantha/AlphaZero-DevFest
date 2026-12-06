/**
 * One-time microphone permission bootstrap page.
 * Chrome suppresses getUserMedia permission prompts in offscreen documents and
 * some side panel contexts; granting permission once on this extension tab unlocks
 * microphone capture for the entire chrome-extension:// origin.
 */

const grantBtn = document.getElementById('grant-btn') as HTMLButtonElement | null;
const statusText = document.getElementById('status-text') as HTMLParagraphElement | null;

async function requestMicrophone(): Promise<void> {
  if (!statusText) return;
  statusText.className = 'perm-status';
  statusText.textContent = 'Requesting microphone permission…';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) {
      track.stop();
    }
    statusText.textContent = 'Microphone enabled! Returning to Google Meet…';
    void chrome.runtime.sendMessage({ type: 'MIC_PERMISSION_GRANTED' }).catch(() => {});
    window.setTimeout(() => {
      window.close();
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
