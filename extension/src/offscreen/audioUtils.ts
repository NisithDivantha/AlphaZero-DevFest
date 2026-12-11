export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(label)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function tryResumeAudioContext(ctx: AudioContext, timeoutMs = 800): Promise<boolean> {
  if (ctx.state === 'running') return true;
  try {
    await withTimeout(ctx.resume(), timeoutMs, 'AudioContext resume timed out');
  } catch {
    // Ignore timeout/autoplay suspension; caller checks ctx.state
  }
  return (ctx.state as AudioContextState) === 'running';
}

/** Vite gives worklet URLs either absolute or root-relative; AudioWorklet needs absolute. */
export function resolveExtensionUrl(url: string): string {
  if (
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url.startsWith('chrome-extension://')
  ) {
    return url;
  }
  return chrome.runtime.getURL(url.replace(/^\//, ''));
}
