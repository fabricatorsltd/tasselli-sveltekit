import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { kitRuntimeGuard } from '../../scripts/runtime-guard.mjs';

export default defineConfig({
  plugins: [
    kitRuntimeGuard(),
    sveltekit({
      adapter: adapter(),
      // Dynamic pages get a nonce per response; the JSON-LD blocks are data and need no script permission.
      csp: { mode: 'auto', directives: { 'script-src': ['self'], 'object-src': ['none'], 'base-uri': ['self'] } },
    }),
  ],
});
