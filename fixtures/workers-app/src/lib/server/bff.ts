import { env } from 'cloudflare:workers';
import { createBff } from '@fabricatorsltd/tasselli-sveltekit-bff';
import { bffConfigFromBindings } from '@fabricatorsltd/tasselli-sveltekit-bff/config';
import { memoryContextStore } from '@fabricatorsltd/tasselli-sveltekit-bff/testing';
import { createTransport } from '@fabricatorsltd/tasselli-sveltekit-bff/transport';
import { providers } from '../providers';
import { fakeBackend } from './backend';

// SvelteKit 3 on Cloudflare has no event.platform; the bindings come from cloudflare:workers.
export const config = bffConfigFromBindings({ envPrefix: 'FIXTURE_', bindings: () => env, knownProviders: providers.ids });

export const transport = createTransport({
  config,
  send: fakeBackend,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }],
});

// Workers has no shared context store yet: createBff loads and composes here, and every session route answers 503
// Bff.InvalidConfiguration, since this configuration has no store settings. The memory store from /testing lives in
// one isolate and loses everything on eviction: it is for this fixture only, never for production.
export const bff = createBff({ config, store: memoryContextStore(), send: fakeBackend, providers });
