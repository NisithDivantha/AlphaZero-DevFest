import { crx } from '@crxjs/vite-plugin';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import manifest from './manifest.json';

export default defineConfig({
  plugins: [react(), crx({ manifest })],
  worker: {
    format: 'es',
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      input: {
        offscreen: decodeURIComponent(
          new URL('./src/offscreen/offscreen.html', import.meta.url).pathname,
        ),
        micPermission: decodeURIComponent(
          new URL('./src/permissions/micPermission.html', import.meta.url).pathname,
        ),
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    cors: {
      origin: [/^chrome-extension:\/\//, /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/],
    },
    hmr: {
      host: 'localhost',
      port: 5173,
    },
  },
  legacy: {
    skipWebSocketTokenCheck: true,
  },
});
