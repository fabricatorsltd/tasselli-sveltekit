import { env } from 'cloudflare:workers';
import { createBff } from '@tasselli/sveltekit-bff';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';
import { createRealtime } from '@tasselli/sveltekit-bff/realtime';
import { memoryContextStore } from '@tasselli/sveltekit-bff/testing';

// The realtime relay on Workers: a BFF with sealed contexts that reaches the backend, the hub included, through the
// service binding FIXTURE_BACKEND_BINDING names. The memory store from /testing lives in one isolate: for this
// fixture only, never for production, where a shared store (a Durable Object) keeps the contexts.
const config = bffConfigFromBindings({ envPrefix: 'FIXTURE_', bindings: () => env, sealedContext: true, contextStore: 'shared' });

export const realtimeBff = createBff({ config, store: memoryContextStore(), bindings: () => env });

export const realtime = createRealtime(realtimeBff, { hubs: [{ name: 'notices', path: '/hubs/notices' }], trace: { trust: 'cf-ray' }, hostCheck: 'url' });
