import { env, waitUntil } from 'cloudflare:workers';
import { createBff } from '@tasselli/bff';
import { bffConfigFromBindings } from '@tasselli/bff/config';
import { defineProductContext } from '@tasselli/bff/context';
import type { BffEvent } from '@tasselli/bff';
import { withUpload } from '@tasselli/bff/files';
import type { HandleLocals } from '@tasselli/bff/hooks';
import { createNotifications, notificationRoutes } from '@tasselli/bff/notifications';
import { google, microsoft } from '@tasselli/bff/providers';
import { memoryContextStore } from '@tasselli/bff/testing';
import { visibleTraceId, type TraceLocals } from '@tasselli/bff/trace';
import { AppError, createTransport, type Send } from '@tasselli/bff/transport';
import { bffRoutes, createWebHandler, notificationWebRoutes, type WebEvent } from '@tasselli/bff/web';
import { defineRoutes } from '@tasselli/seo/policy';
import { robotsHandler } from '@tasselli/seo/robots';
import { sitemapHandler } from '@tasselli/seo/sitemap';
// The in-process backend of the SvelteKit fixture, so both Workers get the same answers (parity-workers.mjs).
import { fakeBackend } from '../../workers-app/src/lib/server/backend.ts';

// A static application on Workers: the routes of fixtures/workers-app through the web handler, and the assets for the rest.

interface Platform {
  env: Record<string, unknown> & { ASSETS: { fetch(request: Request): Promise<Response> } };
}
type Event = WebEvent<Platform>;
const bindings = (event: Pick<Event, 'platform'>) => event.platform.env;
// Its type names the event of SvelteKit, of which it uses nothing.
const backend = fakeBackend as unknown as Send<Event>;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const clock = Date.now;

const config = bffConfigFromBindings<Event>({ envPrefix: 'FIXTURE_', bindings, knownProviders: ['google', 'microsoft'] });
const transport = createTransport<Event>({ config, send: backend, routes: [{ method: 'GET', path: /^\/orders\/[0-9]{1,6}$/ }] });
// This configuration names no store: every session route answers 503.
const unset = createBff<null, unknown, Event>({ config, store: memoryContextStore(), send: backend, providers: [google(), microsoft()] });

// The memory store from /testing lives in one isolate: for this fixture only, never for production.
const bff = createBff<{ ended: boolean }, unknown, Event>({
  config: bffConfigFromBindings<Event>({ envPrefix: 'FIXTURE_', bindings, sealedContext: true, contextStore: 'shared' }),
  store: memoryContextStore(),
  bindings,
  routes: [...notificationRoutes(), { method: 'POST', path: /^\/documents$/, idempotent: true, timeoutMs: 20_000, upload: { types: ['image/png', 'multipart/form-data'], maxBytes: 10_485_760 } }],
  product: defineProductContext<{ ended: boolean }>({ initial: () => ({ ended: false }), validate: (value) => ({ ended: (value as { ended?: unknown } | null)?.ended === true }) }),
  onUnauthorized: async (_event, context) => {
    await sleep(50);
    context.product.ended = true;
  },
  ...(env.FIXTURE_WAIT_UNTIL ? { waitUntil } : {}),
});

/**
 * With `answer` the request ends after that many ms, whatever its work is doing: Workers drop it there. With `later` the
 * clock of the isolate is that many ms ahead while the request runs. The same two as in fixtures/workers-app.
 */
async function dropping(event: Event, work: () => Promise<Response>): Promise<Response> {
  const { answer, later } = Object.fromEntries(event.url.searchParams);
  if (later !== undefined) Date.now = () => clock() + Number(later);
  try {
    return await (answer === undefined ? work() : Promise.race([work(), sleep(Number(answer)).then(() => new Response(null, { status: 202 }))]));
  } finally {
    if (later !== undefined) Date.now = clock;
  }
}

const html = (body: string) => new Response(`<!doctype html>${body}`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
const policy = defineRoutes({ public: ['/about'], assets: ['/sitemap.xml'] });
const sitemap = () =>
  sitemapHandler<BffEvent>({
    routes: policy,
    origin: 'https://app.example',
    async *entries({ url }) {
      if (url.searchParams.has('leave')) await new Promise(() => {});
    },
  });
const [first, second] = [sitemap(), sitemap()];

const handle = createWebHandler<Platform>({
  config,
  policy,
  hostCheck: 'url',
  trace: { trust: 'cf-ray' },
  clientAddress: (request) => request.headers.get('cf-connecting-ip') ?? undefined,
  routes: [
    ...bffRoutes(bff, { apiBase: '/api/rt' }),
    ...notificationWebRoutes(createNotifications(bff, { scope: () => 'fixture:inbox', stream: { enabled: true } }), { apiBase: '/api/rt' }),
    { method: 'GET', path: '/api/state', handler: unset.getState },
    {
      method: 'GET',
      path: '/api/orders/{id}',
      async handler(event) {
        const result = await transport.upstream<{ value: unknown }>(event, `/orders/${encodeURIComponent(event.params.id!)}`);
        return Response.json(result.data.value, { headers: result.headers });
      },
    },
    {
      method: 'POST',
      path: '/api/rt/hold',
      handler: (event) =>
        dropping(event, () =>
          bff.layer.withContext(event, async (context) => {
            const from = Date.now();
            if (event.url.searchParams.has('renew')) await bff.session.refresh(event, context);
            await sleep(Number(event.url.searchParams.get('hold')));
            return Response.json({ from, to: Date.now() });
          }),
        ),
    },
    {
      method: 'POST',
      path: '/api/rt/documents',
      bodyLimit: 10_485_760 + 65_536,
      async handler(event) {
        const { stepUp, proof } = Object.fromEntries(event.url.searchParams);
        return dropping(event, async () => {
          if (proof !== undefined) await bff.layer.withContext(event, async (context) => bff.elevation.holdProof(context, { proof }, event));
          return stepUp === undefined
            ? withUpload(bff, event, '/documents', async (context, file) => Response.json((await bff.session.authenticatedUpstream(event, context, '/documents', { method: 'POST', ...file })).data))
            : withUpload(bff, event, '/documents', async (context, file) => Response.json((await bff.elevation.stepUpWrite(event, context, '/documents', undefined, { ...file })).data), { stepUp: true });
        });
      },
    },
    {
      // Two reads side by side, and the answer as soon as the first one refuses: Workers end the request there, with the
      // other still at work.
      method: 'GET',
      path: '/account',
      async handler(event) {
        const guard = bff.layer.withContext(event, (context) => bff.session.readState(event, context)).then((state) => {
          if (state.status === 'unavailable') throw new AppError(state.error.code, state.error.status);
          if (state.status !== 'authenticated') throw new Response(null, { status: 303, headers: { location: '/sign-in' } });
          return state.identity.userId;
        });
        const page = bff.layer.withContext(event, (context) => bff.session.authenticatedUpstream(event, context, '/notifications/scopes'));
        try {
          const [userId] = await Promise.all([guard, page]);
          return html(`<p data-testid="user">${userId}</p>`);
        } catch (error) {
          if (error instanceof Response) return error;
          throw error;
        }
      },
    },
    {
      method: 'GET',
      path: '/sign-in',
      handler: (event) => bff.layer.withContext(event, async (context) => html(`<h1 data-testid="sign-in" data-csrf="${await bff.layer.csrfToken(event, context)}" data-ended="${context.product.ended}">Sign in</h1>`)),
    },
    { method: 'GET', path: '/robots.txt', handler: robotsHandler({ routes: policy, sitemap: 'https://app.example/sitemap.xml' }) },
    {
      method: 'GET',
      path: '/sitemap.xml',
      async handler(event) {
        const leave = event.url.searchParams.get('leave');
        const answer = (event.url.searchParams.has('second') ? second : first)(event);
        if (leave === null) return answer;
        await sleep(Number(leave));
        return new Response(null, { status: 202 });
      },
    },
    {
      method: 'GET',
      path: '/health',
      handler: ({ locals }) => Response.json({ traceId: visibleTraceId((locals as TraceLocals).trace), presentation: (locals as HandleLocals).presentation, ceremonies: Object.keys(unset.ceremonies.table.entries).length }),
    },
  ],
});

export default {
  fetch: async (request: Request, platformEnv: Platform['env']): Promise<Response> => (await handle(request, { env: platformEnv })) ?? platformEnv.ASSETS.fetch(request),
};
