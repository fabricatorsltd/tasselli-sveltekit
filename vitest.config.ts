import { defaultServerConditions } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Kit packages import each other through the svelte condition, which points at the source, so tests never run
  // against a stale dist.
  ssr: { resolve: { conditions: ['svelte', ...defaultServerConditions] } },
  test: {
    include: ['packages/*/src/**/*.test.ts'],
  },
});
