import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createBff } from '@tasselli/bff';
import { ceremonyTable, emailConfirmation, emailConfirmationCode, emailConfirmationOperation, oidcBegin } from '@tasselli/bff/ceremonies';
import { bffConfigFromEnv } from '@tasselli/bff/config/node';
import { fileContextStore } from '@tasselli/bff/context/file-store';
import { tasselliLinkToken } from '@tasselli/bff/links';
import { createNodeListener, unsubscribeRoute, type NodePlatform } from '@tasselli/bff/node';
import { apple, google, microsoft, providerRegistry } from '@tasselli/bff/providers';
import { visibleTraceId, type TraceLocals } from '@tasselli/bff/trace';
import type { HandleLocals } from '@tasselli/bff/hooks';
import { bffRoutes, createWebHandler, type WebMethod, type WebRoute } from '@tasselli/bff/web';
import type { Send } from '@tasselli/bff/transport';
import { defineRoutes } from '@tasselli/seo/policy';
import { robotsHandler } from '@tasselli/seo/robots';
// The in-process backend of the SvelteKit fixture, so both servers get the same answers (parity-node.mjs).
import { fakeBackend } from '../../node-app/src/lib/server/backend.ts';

// Its type names the event of SvelteKit, of which it uses nothing.
const backend = fakeBackend as unknown as Send;

// A plain Node server for a static application: the BFF of fixtures/node-app through the web handler, and files for the rest.

const providers = providerRegistry([google(), microsoft(), apple()]);
const config = bffConfigFromEnv({ envPrefix: 'FIXTURE_', defaults: { locales: ['en', 'de'], baseLocale: 'en' }, knownProviders: providers.ids, sealedContext: true, secretFiles: true });
const bff = createBff({
  config,
  store: fileContextStore({ directory: process.env.FIXTURE_STATE_DIRECTORY ?? '/nonexistent/fixture-state' }),
  send: backend,
  routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }],
  providers,
  ceremonies: ceremonyTable({
    entries: {
      [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation', token: tasselliLinkToken, answer: ['calls'] }),
      ...emailConfirmationCode(),
      '/oidc/apple/begin': oidcBegin({ provider: 'apple', path: '/auth/oidc/apple/begin' }),
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/product/external/google/begin', callbackPath: '/auth/external/callback' }),
    },
  }),
  oidc: { returnPath: '/sign-in/oidc' },
});

const policy = defineRoutes();
const robots = robotsHandler({ routes: policy });
const write = (method: WebMethod): WebRoute => ({ method, path: '/api/product-write', handler: ({ request }) => Response.json({ written: request.method }) });
const handle = createWebHandler<NodePlatform>({
  config,
  policy,
  crossOriginWrites: process.env.FIXTURE_CROSS_ORIGIN_WRITES?.split(',').filter(Boolean),
  clientAddress: (_request, { req }) => req.socket.remoteAddress,
  routes: [
    ...bffRoutes(bff, { callbacks: { apple: '/auth/oidc/callback/apple' }, sharedCallback: '/auth/external/callback', ownCallback: true }),
    ...(process.env.FIXTURE_UNSUBSCRIBE === 'false' ? [] : [unsubscribeRoute({ config })]),
    {
      method: 'GET',
      path: '/api/orders/{id}',
      async handler(event) {
        const result = await bff.transport.upstream<{ value: unknown }>(event, `/orders/${encodeURIComponent(event.params.id!)}`);
        return Response.json(result.data.value, { headers: result.headers });
      },
    },
    ...(['POST', 'PUT', 'PATCH', 'DELETE'] as const).map(write),
    { method: 'GET', path: '/robots.txt', handler: robots },
    { method: 'GET', path: '/health', handler: ({ locals }) => Response.json({ traceId: visibleTraceId((locals as TraceLocals).trace), presentation: (locals as HandleLocals).presentation }) },
  ],
});

// Three files by name: how a product serves its files is its own business.
const files: Record<string, string> = { '/': 'text/html; charset=utf-8', '/index.html': 'text/html; charset=utf-8', '/client.js': 'text/javascript; charset=utf-8' };
const listener = createNodeListener(handle, { origin: process.env.FIXTURE_PUBLIC_ORIGIN ?? 'https://app.example' });
const server = createServer((req, res) =>
  listener(req, res, async () => {
    const path = req.url!.split('?')[0]!;
    const type = files[path];
    if (type === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': type, 'content-security-policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
    res.end(await readFile(join(import.meta.dirname, 'public', path === '/' ? 'index.html' : path)));
  }),
);
server.listen(Number(process.env.PORT ?? 0), '127.0.0.1', () => {
  const address = server.address();
  console.log(`Listening on http://127.0.0.1:${typeof address === 'object' ? address?.port : address}`);
});
