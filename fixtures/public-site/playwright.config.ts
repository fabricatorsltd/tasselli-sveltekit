import { defineConfig } from '@playwright/test';
import type { LighthouseFixtures, LighthouseWorkerFixtures } from '@fabricatorsltd/tasselli-sveltekit-tools/seo-checks/playwright';

// The built app (adapter-node, not a dev server) on a fixed local port. Its public origin is https://app.example, which
// the host check enforces, so Chromium maps that name to the local port instead of the app relaxing the check.
const port = Number(process.env.FIXTURE_PORT ?? 41731);
const mapHost = `--host-resolver-rules=MAP app.example 127.0.0.1:${port}`;

export default defineConfig<LighthouseFixtures, LighthouseWorkerFixtures>({
  testDir: 'tests',
  workers: 1,
  // One retry in CI for a flaky browser start or Lighthouse run; a failure that repeats still fails.
  retries: process.env.CI ? 1 : 0,
  timeout: 180_000,
  reporter: [['list']],
  webServer: {
    command: 'node build/index.js',
    port,
    reuseExistingServer: false,
    env: {
      HOST: '127.0.0.1',
      PORT: String(port),
      ORIGIN: 'https://app.example',
      FIXTURE_PUBLIC_ORIGIN: 'https://app.example',
      FIXTURE_BACKEND_ORIGIN: 'https://api.example',
      FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
    },
  },
  use: {
    baseURL: 'http://app.example',
    launchOptions: { args: [mapHost] },
    lighthouseArgs: [mapHost],
  },
});
