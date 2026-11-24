import { defineConfig } from '@playwright/test';

// The built page, served by `vite preview` on a fixed local port, driven in Chromium: the modal dialog behavior a
// simulated DOM cannot prove (top layer, inert page, Escape, focus return) and the real key events of the shift skip.
const port = Number(process.env.FIXTURE_UI_PORT ?? 41732);

export default defineConfig({
  testDir: 'tests',
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  reporter: [['list']],
  webServer: { command: `npx vite preview --host 127.0.0.1 --port ${port} --strictPort`, port, reuseExistingServer: false },
  use: { baseURL: `http://127.0.0.1:${port}` },
});
