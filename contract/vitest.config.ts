import { defineConfig } from 'vitest/config';
import { sourceAliases } from '../scripts/source-aliases.mjs';

// Run by `npm run test:contract`, which starts the Foundation host first; never part of `npm test`.
export default defineConfig({
  resolve: { alias: sourceAliases() },
  test: {
    root: import.meta.dirname,
    include: ['*.contract.test.ts'],
    testTimeout: 60_000,
    fileParallelism: false,
  },
});
