import { env, waitUntil } from 'cloudflare:workers';
import { building } from '$app/env';
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { defineProductContext } from '@tasselli/sveltekit-bff/context';
import { createNotifications, notificationRoutes } from '@tasselli/sveltekit-bff/notifications';
import { createRealtime } from '@tasselli/sveltekit-bff/realtime';
import { memoryContextStore } from '@tasselli/sveltekit-bff/testing';

// The realtime relay on Workers: a BFF with sealed contexts that reaches the backend, the hub included, through the
// service binding FIXTURE_BACKEND_BINDING names. The memory store from /testing lives in one isolate: for this
// fixture only, never for production, where a shared store (a Durable Object) keeps the contexts.
const config = bffConfigFromBindings({ envPrefix: 'FIXTURE_', bindings: () => env, sealedContext: true, contextStore: 'shared' });

/** How each download of this isolate ended, for download-smoke.mjs. */
export const downloads: string[] = [];

// With FIXTURE_WAIT_UNTIL a refresh outlives the request that sent it (dropped-smoke.mjs runs both ways). The product keeps
// that a session ended, for the sign-in page.
export const realtimeBff = createBff({
  config,
  store: memoryContextStore(),
  bindings: () => env,
  routes: [
    ...notificationRoutes(),
    { method: 'GET', path: /^\/documents\/[a-z]{1,20}\/content$/, download: true, name: 'documents.content', timeoutMs: 2_000 },
    { method: 'POST', path: /^\/documents$/, idempotent: true, timeoutMs: 20_000, upload: { types: ['image/png', 'multipart/form-data'], maxBytes: 10_485_760 } },
  ],
  observe: ({ route, outcome }) => void (route === 'documents.content' && downloads.push(outcome)),
  product: defineProductContext<{ ended: boolean }>({ initial: () => ({ ended: false }), validate: (value) => ({ ended: (value as { ended?: unknown } | null)?.ended === true }) }),
  onUnauthorized: async (_event, context) => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    context.product.ended = true;
  },
  ...(!building && env.FIXTURE_WAIT_UNTIL ? { waitUntil } : {}),
});

export const realtime = createRealtime(realtimeBff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], trace: { trust: 'cf-ray' }, hostCheck: 'url' });

// The notification stream on Workers: the upstream hub socket is an Upgrade fetch through the same binding.
export const notifications = createNotifications(realtimeBff, { scope: () => 'fixture:inbox', stream: { enabled: true } });
