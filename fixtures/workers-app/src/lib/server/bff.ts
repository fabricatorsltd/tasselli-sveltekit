import { env } from 'cloudflare:workers';
import { bffConfigFromBindings } from '@fabricatorsltd/tasselli-sveltekit-bff/config';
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
