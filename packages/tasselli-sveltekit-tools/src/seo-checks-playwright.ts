import { createServer } from 'node:net';
import { chromium, test as base } from '@playwright/test';
import { runLighthouse, type LighthouseResult } from './seo-checks.ts';

// Not a literal, so the build needs no Lighthouse types: the package is the product's, installed only to audit.
const lighthouseModule: string = 'lighthouse';

// Playwright fixtures for the Lighthouse budgets: a Chromium that Playwright launches with a remote debugging port,
// which Lighthouse then drives. Use `test` instead of Playwright's, set `lighthouseArgs` in `use`, and call `audit`.

/**
 * True when the `lighthouse` package can be imported (version 13 needs Node 22.19 or later; under Playwright, Node 22.17
 * fails the import with a module loader assertion fixed in Node 22.18.0).
 */
export async function lighthouseAvailable(): Promise<boolean> {
  try {
    await import(lighthouseModule);
    return true;
  } catch {
    return false;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

export interface LighthouseFixtures {
  /** Runs Lighthouse (SEO and performance, mobile profile) against a URL in the shared Chromium. */
  audit: (url: string, formFactor?: 'mobile' | 'desktop') => Promise<LighthouseResult>;
}

export interface LighthouseWorkerFixtures {
  /**
   * Extra Chromium arguments, for example `--host-resolver-rules=MAP app.example 127.0.0.1:4173` to reach a server whose
   * public origin is a name that does not resolve.
   */
  lighthouseArgs: string[];
  lighthousePort: number;
}

export const test = base.extend<LighthouseFixtures, LighthouseWorkerFixtures>({
  lighthouseArgs: [[], { option: true, scope: 'worker' }],
  lighthousePort: [
    async ({ lighthouseArgs }, use) => {
      const port = await freePort();
      const browser = await chromium.launch({ args: [`--remote-debugging-port=${port}`, ...lighthouseArgs] });
      try {
        await use(port);
      } finally {
        await browser.close();
      }
    },
    { scope: 'worker' },
  ],
  audit: async ({ lighthousePort }, use) => {
    await use((url, formFactor) => runLighthouse(url, { port: lighthousePort, formFactor }));
  },
});

export { expect } from '@playwright/test';
