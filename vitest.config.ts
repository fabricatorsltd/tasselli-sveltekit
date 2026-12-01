import { svelte } from '@sveltejs/vite-plugin-svelte';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defineConfig } from 'vitest/config';
import { sourceAliases } from './scripts/source-aliases.mjs';

// Three projects. `unit` runs in Node (and, for the Workers-safe files, in workerd through scripts/workers-tests.mjs,
// which alone runs the Workers-only *.workers.test.ts files);
// it also runs the release script tests (scripts/*.test.mjs), except on Windows: the release scripts start npm through
// execFileSync, which cannot run npm.cmd, their tests plant POSIX shell fakes for npm and gh, and releases run only on
// ubuntu-latest.
// `ssr` renders the Svelte components of tasselli-sveltekit-ui on the server (*.ssr.test.ts) and `components` mounts them in
// jsdom (*.component.test.ts).
export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: sourceAliases() },
        test: { name: 'unit', include: ['packages/*/src/**/*.test.ts', 'scripts/*.test.mjs'], exclude: ['**/*.component.test.ts', '**/*.ssr.test.ts', '**/*.workers.test.ts', '**/node_modules/**', ...(process.platform === 'win32' ? ['scripts/release.test.mjs'] : [])] },
      },
      {
        plugins: [svelte()],
        resolve: { alias: sourceAliases() },
        test: { name: 'ssr', environment: 'node', include: ['packages/*/src/**/*.ssr.test.ts'] },
      },
      {
        plugins: [svelte(), svelteTesting()],
        resolve: { alias: sourceAliases() },
        test: {
          name: 'components',
          environment: 'jsdom',
          include: ['packages/*/src/**/*.component.test.ts'],
          setupFiles: ['packages/tasselli-sveltekit-ui/test/setup.ts'],
        },
      },
    ],
  },
});
