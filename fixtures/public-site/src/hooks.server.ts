import type { Handle } from '@sveltejs/kit/hooks';
import { sequence } from '@sveltejs/kit/hooks';
import { createHandle, createHandleError } from '@fabricatorsltd/tasselli-sveltekit-bff/hooks';
import { routePolicy } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';

// A stand-in for a product's session: the cookie holds a name. It is read for private routes only, so a public
// response is the same for every visitor and never depends on a cookie.
const session: Handle = ({ event, resolve }) => {
  if (routePolicy(routes, event).visibility === 'private') {
    const name = event.cookies.get('fixture-session');
    if (name) event.locals.user = name;
  }
  return resolve(event);
};

export const handle = sequence(createHandle({ config, routes }), session);
export const handleError = createHandleError();
