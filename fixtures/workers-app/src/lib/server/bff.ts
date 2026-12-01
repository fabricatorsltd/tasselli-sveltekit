import { env } from 'cloudflare:workers';
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { memoryContextStore } from '@tasselli/sveltekit-bff/testing';
import { createTransport } from '@tasselli/sveltekit-bff/transport';
import { providers } from '../providers';
import { fakeBackend } from './backend';

// SvelteKit 3 on Cloudflare has no event.platform; the bindings come from cloudflare:workers.
export const config = bffConfigFromBindings({ envPrefix: 'FIXTURE_', bindings: () => env, knownProviders: providers.ids });

export const transport = createTransport({
  config,
  send: fakeBackend,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }],
});

// The backend behind the platform binding FIXTURE_BACKEND_BINDING names, with no send port of its own: the smoke test
// binds BACKEND to a Worker and leaves FIXTURE_BACKEND_ORIGIN unset.
export const bindingTransport = createTransport({
  config,
  bindings: () => env,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }],
});

// This fixture keeps no shared context store: createBff loads and composes here, and every session route answers 503
// Bff.InvalidConfiguration, since this configuration has no store settings. The memory store from /testing lives in
// one isolate and loses everything on eviction: it is for this fixture only, never for production.
export const bff = createBff({ config, store: memoryContextStore(), send: fakeBackend, providers });
