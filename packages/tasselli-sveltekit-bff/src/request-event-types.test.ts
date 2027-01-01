import type { RequestEvent, RequestHandler, ServerLoadEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { assert, test } from 'vitest';
import { ceremonyTable, emailConfirmationForm } from './ceremonies.ts';
import { bffConfigFromBindings, defineBffConfig, type BffConfig } from './config.ts';
import { createContextLayer, defineProductContext, type ContextLayer, type ContextStore, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { forwardUpload, withUpload, type UploadedBody } from './files.ts';
import { createHoneypotHandle } from './honeypot.ts';
import { createHandle, createHandleError } from './hooks.ts';
import { createBff, type Bff } from './index.ts';
import { quietEvent, requestState } from './input.ts';
import { createNotifications } from './notifications.ts';
import { createPresence } from './presence.ts';
import { createRealtime } from './realtime.ts';
import { createSearch } from './search.ts';
import { createSession, type Session, type SessionOptions, type SessionStrategy } from './session.ts';
import { requestEvent } from './testing.ts';
import { quietly } from './trace.ts';
import { createTransport, errorResponse, type Send, type Transport } from './transport.ts';
import { createWebhooks } from './webhooks.ts';
import { createWorkflows } from './workflows.ts';

// What a product writes against the public subpaths, as the guides show it, typed with SvelteKit's RequestEvent.
// `npm run check` compiles it; nothing here runs.

declare global {
  namespace App {
    interface Platform {
      env?: { API: { fetch: typeof fetch }; REGION: string };
    }
  }
}

type Product = { companyScope: string | null; team: string };
type State = { locale: string };

export async function product(store: ContextStore, event: RequestEvent, load: ServerLoadEvent, productContext: ReturnType<typeof defineProductContext<Product>>) {
  const config: BffConfig = defineBffConfig((input) => ({ publicOrigin: input.platform?.env?.REGION }), { sealedContext: true });
  bffConfigFromBindings({ envPrefix: 'APP_', bindings: (input) => input.platform?.env });
  config(event);
  const send: Send = (input: RequestEvent) => ({ origin: input.url.origin, fetch: input.platform?.env?.API.fetch ?? input.fetch });

  const callbacks = {
    onUnauthorized: (input: RequestEvent, context: KitContext<Product>) => void [input.platform?.env, context.product.team],
    onBindingChange: (input: RequestEvent, context: KitContext<Product>, change: { path: string; bound: boolean }) => void [input.platform?.env, context, change],
    preferredLocale: (state: State | null | undefined) => state?.locale,
  };

  // Without type arguments: they are inferred from the options.
  const inferred = createBff({
    config,
    store,
    product: productContext,
    send,
    routes: [],
    bindings: (input) => input.platform?.env,
    extraHeaders: (input, request) => ({ 'x-region': input.platform?.env?.REGION ?? request.method }),
    presentation: (input) => ({ locale: input.platform?.env?.REGION }),
    ...callbacks,
    onUnauthorized: (input, context) => void [input.platform?.env?.REGION, input.fetch, input.isDataRequest, context.product.team],
  });
  // With type arguments.
  const bff: Bff<Product, State> = createBff<Product, State>({ config, store, product: productContext, send, ...callbacks });
  const bare = createBff({ config, store });
  const named: Bff<null> = bare;
  void [inferred, named];

  const get: RequestHandler = bff.getState;
  const navigate: RequestHandler = bff.navigate;
  const cancel: RequestHandler = bff.cancel;
  const callback: RequestHandler = bff.oidcCallback('google');
  const own: RequestHandler = bff.oidcOwnCallback();
  const operation: RequestHandler = bff.operation('login');
  const forms = emailConfirmationForm(bff);
  emailConfirmationForm<Product>(bff);
  const page: (input: RequestEvent) => Promise<unknown> = forms.load;
  void [get, navigate, cancel, callback, own, operation, page, forms.actions.request, forms.actions.code];

  const layer: ContextLayer<Product> = createContextLayer<Product>({ config, store, product: productContext });
  createContextLayer({ config, store });
  const strategy: SessionStrategy = bff.session.strategy;
  const custom: SessionStrategy = {
    ...strategy,
    requestHeaders: (input: RequestEvent) => ({ 'x-region': input.platform?.env?.REGION ?? '' }),
  };
  const options: SessionOptions<Product, State> = {
    layer,
    transport: { config, routes: [], send, bindings: (input) => input.platform?.env },
    session: custom,
    onUnauthorized: (input, context) => void [input.platform?.env?.REGION, input.fetch, context.product.team],
  };
  const session: Session<Product, State> = createSession<Product, State>(options);
  createSession({ layer, transport: { config, routes: [] }, ...callbacks });
  const steps = createElevation({ session, returnTarget: (view) => view });
  createElevation<Product>({ session });
  ceremonyTable();

  const transport: Transport = createTransport({
    config,
    routes: [],
    send,
    bindings: (input) => input.platform?.env,
    extraHeaders: (input) => ({ 'x-region': input.platform?.env?.REGION ?? '' }),
    observe: (observation) => void observation,
  });
  await transport.upstream(event, '/documents', { method: 'POST' });

  await layer.withContext(event, async (context) => {
    await session.authenticatedUpstream(event, context, '/documents');
    await session.call<State>(event, context, '/documents');
    await steps.stepUpWrite(event, context, '/documents', {});
    return layer.csrfToken(event, context);
  });

  const notifications = createNotifications(bff, {
    scope: (input, context) => (input.platform?.env?.REGION ? context.product.companyScope : null),
  });
  createNotifications<Product, State>(bff, { scope: (_input: RequestEvent, context) => context.product.companyScope });
  const presence = createPresence(bff, { stream: { enabled: true } });
  createPresence<Product, State>(bff);
  const search = createSearch(bff);
  createSearch<Product, State>(bff);
  const webhooks = createWebhooks(bff, { scope: (input, context) => (input.platform?.env ? context.product.team : null), stepUp: true });
  createWebhooks<Product, State>(bff, { scope: (_input: RequestEvent, context) => context.product.team });
  const workflows = createWorkflows(bff, { scope: (input, context) => (input.platform?.env ? context.product.team : null) });
  createWorkflows<Product, State>(bff, { scope: (_input: RequestEvent, context) => context.product.team });
  const handlers: RequestHandler[] = [
    notifications.list, notifications.remove, notifications.stream, presence.read, presence.beat, presence.leave, presence.stream,
    search.search, search.events, search.settings, webhooks.list, webhooks.create, webhooks.redeliver,
    workflows.kinds, workflows.list, workflows.publish,
  ];
  void handlers;

  const realtime = createRealtime(bff, { hubs: [{ name: 'notifications', path: '/hubs/notifications' }] });
  createRealtime<Product, State>(bff, { hubs: [] });
  const honeypot: Handle = createHoneypotHandle({ config, send, answer: (input, entry) => new Response(input.platform?.env?.REGION ?? entry) });
  const handle: Handle = createHandle({
    config,
    pageMarkup: (input) => ({ attributes: input.platform?.env?.REGION ?? '' }),
  });
  const handleError = createHandleError();
  void [realtime, honeypot, handle, handleError];

  const state = requestState((input) => Promise.resolve(input.platform?.env?.REGION));
  const read: Promise<string | undefined> = state(event);
  const typed = requestState<string | undefined>(async (input: RequestEvent) => input.platform?.env?.REGION);
  const quiet: Promise<string | undefined> = quietly(event, async (inner) => inner.platform?.env?.REGION);
  quietly<number>(event, async (inner: RequestEvent) => inner.fetch.length);
  void [read, typed, quiet, quietEvent(load).platform?.env];

  const upload: RequestHandler = async (input) => {
    try {
      await withUpload(bff, input, '/documents', (context, file) => bff.session.authenticatedUpstream(input, context, '/documents', { method: 'POST', ...file }), { stepUp: true });
      const answer = await withUpload<number, Product, State>(bff, input, '/documents', async (context: KitContext<Product>, file: UploadedBody) => context.product.team.length + Number(file.contentType));
      await forwardUpload(bff.transport, input, '/webhooks/acme', (file) => bff.transport.upstream(input, '/webhooks/acme', { method: 'POST', ...file }));
      await forwardUpload<number>(transport, input, '/webhooks/acme', async () => answer);
      return new Response(null);
    } catch (error) {
      return errorResponse(error, input);
    }
  };

  const fake = requestEvent({ platform: { env: { API: { fetch }, REGION: 'x' } } });
  const real: RequestEvent = fake;
  await layer.withContext(fake, async (context) => context.product.team);
  void [upload, real.platform?.env?.REGION];
}

test('the documented callbacks and factories compile with RequestEvent', () => assert.isFunction(product));
