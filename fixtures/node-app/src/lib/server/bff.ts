import { bffConfigFromEnv } from '@fabricatorsltd/tasselli-sveltekit-bff/config/node';
import { createTransport } from '@fabricatorsltd/tasselli-sveltekit-bff/transport';
import { providers } from '../providers';
import { fakeBackend } from './backend';

export const config = bffConfigFromEnv({
  envPrefix: 'FIXTURE_',
  defaults: { locales: ['en', 'de'], baseLocale: 'en' },
  knownProviders: providers.ids,
});

export const transport = createTransport({
  config,
  send: fakeBackend,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }],
});
