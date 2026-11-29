import { defineConfig } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The built app (adapter-node) on a fixed local port. Its public origin is https://app.example, which the host check
// enforces, so Chromium maps that name to the local port instead of the app relaxing the check. Tests that write
// reach it over https through a TLS front (tls-front.mjs) on a second port.
const port = Number(process.env.FIXTURE_PORT ?? 41741);
const frontPort = Number(process.env.FIXTURE_FRONT_PORT ?? 41742);

export default defineConfig({
  testDir: 'tests',
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  webServer: [
    {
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
        FIXTURE_STATE_DIRECTORY: join(mkdtempSync(join(tmpdir(), 'fixture-node-browser-')), 'contexts'),
        FIXTURE_STATE_KEY: 'k'.repeat(43),
        FIXTURE_SINGLE_NODE: 'true',
      },
    },
    { command: 'node tls-front.mjs', port: frontPort, reuseExistingServer: false, env: { FRONT_PORT: String(frontPort), FIXTURE_PORT: String(port) } },
  ],
  projects: [
    {
      name: 'http',
      testIgnore: /sign-in\.spec\.ts/,
      use: { baseURL: 'http://app.example', launchOptions: { args: [`--host-resolver-rules=MAP app.example 127.0.0.1:${port}`] } },
    },
    {
      name: 'https',
      testMatch: /sign-in\.spec\.ts/,
      use: { baseURL: 'https://app.example', ignoreHTTPSErrors: true, launchOptions: { args: [`--host-resolver-rules=MAP app.example 127.0.0.1:${frontPort}`] } },
    },
  ],
});
