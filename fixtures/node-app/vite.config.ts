import { hardenDevServer, requireMessages } from '@tasselli/sveltekit-tools';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { providers } from './src/lib/providers';
import { kitRuntimeGuard } from '../../scripts/runtime-guard.mjs';

export default defineConfig({
  plugins: [kitRuntimeGuard(), hardenDevServer(), requireMessages(), sveltekit({ adapter: adapter({ out: process.env.FIXTURE_ADAPTER_OUT ?? 'build' }), csrf: { trustedOrigins: [...providers.origins] } })],
});
