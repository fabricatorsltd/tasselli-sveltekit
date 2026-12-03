// The Worker of the notification stream's Workers contract case (notification-stream.contract.test.ts): a BFF whose send
// port is the Workers fetch to the contract host, with three routes (state, password login, stream) on test request
// events. The stream's upstream is the default one on Workers, a fetch with Upgrade through the send port. Bundled by
// the test with the Kit's sources; runs in workerd (Miniflare) with Node.js compatibility off.
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { createNotifications, notificationRoutes } from '@tasselli/sveltekit-bff/notifications';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';

const contextCookie = '__Host-app-context';
let settings;
let routes;

function build(env) {
  const config = defineBffConfig(
    () => ({ publicOrigin: env.PUBLIC_ORIGIN, backendOrigin: 'https://api.contract.test', bffSecret: env.BFF_SECRET, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey: env.STATE_KEY, singleNode: 'true' }),
    { sealedContext: true },
  );
  const bff = createBff({
    config,
    store: memoryContextStore(),
    send: () => ({ origin: env.BACKEND, fetch: (input, init) => fetch(input, init) }),
    routes: notificationRoutes(),
    ceremonies: ceremonyTable({ enable: ['/login/password'] }),
  });
  const notifications = createNotifications(bff, { scope: (event) => event.url.searchParams.get('scope') ?? 'contract:inbox', stream: { enabled: true } });
  return { '/api/state': bff.getState, '/api/login/password': bff.operation('/login/password'), '/api/notifications/stream': notifications.stream };
}

export default {
  async fetch(request, env) {
    settings ??= env;
    routes ??= build(settings);
    const url = new URL(request.url);
    const handler = routes[url.pathname];
    if (!handler) return new Response(null, { status: 404 });
    const cookies = Object.fromEntries(
      (request.headers.get('cookie') ?? '')
        .split(';')
        .map((part) => part.trim().split('='))
        .filter(([name]) => name === contextCookie),
    );
    const headers = Object.fromEntries([...request.headers].filter(([name]) => name !== 'cookie'));
    const body = request.method === 'GET' ? undefined : await request.text();
    const event = requestEvent({ url: request.url, method: request.method, headers, body, cookies });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
    if (!write?.value) return response;
    const answer = new Response(response.body, response);
    answer.headers.append('set-cookie', `${contextCookie}=${write.value}`);
    return answer;
  },
};
