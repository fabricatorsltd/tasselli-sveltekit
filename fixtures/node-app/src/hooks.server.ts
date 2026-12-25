import { getRequestEvent } from '$app/server';
import { sequence } from '@sveltejs/kit/hooks';
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { usePresentation } from '@tasselli/sveltekit-presentation/time';
import { pageMarkup } from './lib/accessibility';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';
import { realtime } from './lib/server/realtime';

usePresentation(() => getRequestEvent().locals.presentation);

// The realtime handle first: it answers its prefix (and the server wrapper's probe) without calling resolve.
// The smoke checks run with the origin check of writes and without it.
const crossOriginWrites = process.env.FIXTURE_CROSS_ORIGIN_WRITES?.split(',').filter(Boolean);
export const handle = sequence(realtime.handle, createHandle({ config, routes, pageMarkup, crossOriginWrites }));
export const handleError = createHandleError();
