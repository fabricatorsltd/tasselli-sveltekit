import { createBff } from '@fabricatorsltd/tasselli-sveltekit-bff';
import { ceremonyTable, emailConfirmation, emailConfirmationOperation } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';
import { bffConfigFromEnv } from '@fabricatorsltd/tasselli-sveltekit-bff/config/node';
import { tasselliLinkToken } from '@fabricatorsltd/tasselli-sveltekit-bff/links';
import { fileContextStore } from '@fabricatorsltd/tasselli-sveltekit-bff/context/file-store';
import { providers } from '../providers';
import { fakeBackend } from './backend';

declare const process: { env: Record<string, string | undefined> };

export const config = bffConfigFromEnv({
  envPrefix: 'FIXTURE_',
  defaults: { locales: ['en', 'de'], baseLocale: 'en' },
  knownProviders: providers.ids,
  sealedContext: true,
});

// The store opens its directory on first use; the configuration check answers 503 before that when it is unset.
export const bff = createBff({
  config,
  store: fileContextStore({ directory: process.env.FIXTURE_STATE_DIRECTORY ?? '/nonexistent/fixture-state' }),
  send: fakeBackend,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }],
  providers,
  ceremonies: ceremonyTable({
    entries: { [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation', token: tasselliLinkToken, answer: ['calls'] }) },
  }),
});

export const transport = bff.transport;
