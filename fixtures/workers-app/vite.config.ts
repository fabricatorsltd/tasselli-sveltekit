import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { providers } from './src/lib/providers';
import { kitRuntimeGuard } from '../../scripts/runtime-guard.mjs';

export default defineConfig({
  plugins: [kitRuntimeGuard(), sveltekit({ adapter: adapter(), csrf: { trustedOrigins: [...providers.origins] } })],
});
