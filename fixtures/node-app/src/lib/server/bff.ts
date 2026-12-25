import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable, emailConfirmation, emailConfirmationCode, emailConfirmationForm, emailConfirmationOperation, oidcBegin } from '@tasselli/sveltekit-bff/ceremonies';
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';
import { tasselliLinkToken } from '@tasselli/sveltekit-bff/links';
import { notificationRoutes } from '@tasselli/sveltekit-bff/notifications';
import { fileContextStore } from '@tasselli/sveltekit-bff/context/file-store';
import { providers } from '../providers';
import { fakeBackend } from './backend';

declare const process: { env: Record<string, string | undefined> };

export const config = bffConfigFromEnv({
  envPrefix: 'FIXTURE_',
  defaults: { locales: ['en', 'de'], baseLocale: 'en' },
  knownProviders: providers.ids,
  sealedContext: true,
  secretFiles: true,
});

// The store opens its directory on first use; the configuration check answers 503 before that when it is unset.
export const bff = createBff({
  config,
  store: fileContextStore({ directory: process.env.FIXTURE_STATE_DIRECTORY ?? '/nonexistent/fixture-state' }),
  send: fakeBackend,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }, ...notificationRoutes()],
  providers,
  ceremonies: ceremonyTable({
    entries: {
      [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation', token: tasselliLinkToken, answer: ['calls'] }),
      ...emailConfirmationCode(),
      // Apple answers with a cross-site form_post, which SvelteKit admits only from csrf.trustedOrigins.
      '/oidc/apple/begin': oidcBegin({ provider: 'apple', path: '/auth/oidc/apple/begin' }),
      // A runtime provider with a return address of its own (oidcOwnCallback).
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/product/external/google/begin', callbackPath: '/auth/external/callback' }),
    },
  }),
  oidc: { returnPath: '/sign-in/oidc' },
});

// The signed-in email confirmation by code, without JavaScript: the page's load and form actions.
export const emailForms = emailConfirmationForm(bff);

export const transport = bff.transport;
