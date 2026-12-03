import { env } from 'cloudflare:workers';
import { getRequestEvent } from '$app/server';
import { sequence, type Handle } from '@sveltejs/kit/hooks';
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { usePresentation } from '@tasselli/sveltekit-presentation/time';
import { pageMarkup } from './lib/accessibility';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';
import { realtime } from './lib/server/realtime';

usePresentation(() => getRequestEvent().locals.presentation);

// On Workers the request URL carries the Host the edge received (Miniflare also rewrites the Host header).
// The realtime handle first: its 101 passes no presentation, cache or security header work. FIXTURE_REALTIME_ORDER
// set to kit-first reverses the order, for the smoke test's check of a 101 behind the whole createHandle.
const kit = createHandle({ config, routes, trace: { trust: 'cf-ray' }, hostCheck: 'url', pageMarkup });
const realtimeFirst = sequence(realtime.handle, kit);
const kitFirst = sequence(kit, realtime.handle);
export const handle: Handle = (input) => ((env as { FIXTURE_REALTIME_ORDER?: string }).FIXTURE_REALTIME_ORDER === 'kit-first' ? kitFirst : realtimeFirst)(input);
export const handleError = createHandleError();
