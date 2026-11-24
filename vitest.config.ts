import { svelte } from '@sveltejs/vite-plugin-svelte';
import { svelteTesting } from '@testing-library/svelte/vite';
import { defineConfig } from 'vitest/config';
import { sourceAliases } from './scripts/source-aliases.mjs';

// Two projects. `unit` runs in Node (and, for the Workers-safe files, in workerd through scripts/workers-tests.mjs).
// `components` mounts the Svelte components of tasselli-sveltekit-ui in jsdom; those files end in .component.test.ts.
export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: sourceAliases() },
        test: { name: 'unit', include: ['packages/*/src/**/*.test.ts'], exclude: ['**/*.component.test.ts', '**/node_modules/**'] },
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
