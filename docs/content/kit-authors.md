# Write a kit for another framework

This page is for the author of a kit that puts Tasselli on a framework other than SvelteKit, such as Vue, Angular or
React. The Kit ships none for them. A kit supplies an adapter from its requests to the core's, the place where the
server steps run, its own components and a binding to its reactive values. The core supplies the rest.

A product whose pages are static files needs no kit on the server: [the web handler](web-handler.md) is enough.

It is new after 0.10.0. All packages share one version: pin it exactly. Before 1.0 a minor release may break.

## The packages

| Package | What it gives | Where it runs |
| --- | --- | --- |
| `@tasselli/bff` | Configuration, sessions, CSRF, step-up, ceremonies, transport, the server steps, `/web` | Server |
| `@tasselli/presentation` | Locale, time zone and date formats, accessibility preferences, the browser client of the BFF | Both |
| `@tasselli/seo` | The indexing policy, head data, structured data, sitemap, llms.txt, robots | Both |
| `@tasselli/ui-core` | The logic, messages and theme of the screens, without components | Browser, loads on a server |

The `package.json` of each names its subpaths, and its README says what they hold. Neither `ui-core` nor `presentation`
depends on `bff`: keep it that way in your package, so that no server code reaches a browser bundle.

## The server: a handler or the steps

If your framework renders no page on the server, call `createWebHandler` and stop here. If it does, or it runs a locale
middleware of its own, call the steps of `@tasselli/bff/hooks` around your router, as the SvelteKit package does.

`bffRoutes(bff)` and the `*WebRoutes` functions of `/web` also serve a router of your own: each answers a list of
`{ method, path, handler }`, with `formOrigins` on the callbacks. Keep the parameter names, which the handlers read in
`event.params`. `unsubscribeRoute` is the exception: only `createWebHandler` serves it. On a Node server of your own use
`nodeUnsubscribeForwarder` of `/node`, after `checkNodeUnsubscribeOptions`; on Workers, `/unsubscribe-worker`.

A router of your own matches as the web handler does. It splits the path before it decodes, and answers 404 to an empty
segment, an invalid escape, and a segment that holds a slash or a backslash once decoded: a product route may put a
parameter in the path of a call to the backend. A literal segment goes before a `{name}`. The lists write `/x/{id}`,
while `route.id` must be `/x/[id]`.

## The event you supply

Every handler takes a `BffEvent`, exported by the root entry.

| Member | What your adapter puts there |
| --- | --- |
| `request`, `url` | The `Request`, with its `signal` and the `Host` header the client sent, and its parsed address |
| `params`, `route.id` | The parameters, decoded once, and the matched route in SvelteKit's syntax: `/api/orders/[id]`. The indexing policy compares it |
| `cookies` | `get`, `getAll`, `set`, `delete`, `serialize` |
| `locals` | One empty object for the request. The core keeps the trace and the presentation in it |
| `platform` | What the host has for the request. Your callbacks read it, `bffConfigFromBindings` too |
| `isSubRequest` | `true` only for a request your server made to itself, in process. It skips the host and origin checks, so never take it from what the client sent |
| `getClientAddress()` | The address the host vouches for, or `''`. The backend limits sign-in attempts by it: [read no header a client can write](web-handler.md#the-address-of-the-client) |
| `setHeaders(headers)` | Headers to put on the response. Refuse `set-cookie` here |

The steps compare `Host` with the public origin and answer 421 when it differs or is missing. The option
`hostCheck: 'url'` compares the host of `request.url` instead. Use it only where the runtime builds that address from the
host it received, as Workers do. An adapter that builds it from the configured origin would compare the origin with
itself, and the check would always pass.

An adapter keeps four rules:

- One `cookies` object for the whole HTTP request, also when the event is copied. The core keys its state by it.
- `cookies.get` sees what `set` and `delete` did earlier in the same request.
- The members survive `{ ...event }`: own properties, not those of a prototype.
- The cookie methods work when they are called through an object derived from `cookies`, so a class with `#private`
  fields does not do.

Your adapter sends a cookie `Secure`, `HttpOnly` and `SameSite=Lax` unless the caller says otherwise, each in its own
`Set-Cookie` header. `path` has no default: the caller always names it.

## The steps, in order

```ts
import type { BffEvent, BffHandler } from '@tasselli/bff';
import type { BffConfig } from '@tasselli/bff/config';
import { createRequestSteps, localeRequest, routeEvent } from '@tasselli/bff/hooks';
import { errorResponse, AppError } from '@tasselli/bff/transport';
import { PageNotFoundError } from '@tasselli/seo/head';

export interface Adapter {
  /** The origins, besides the public one, that may post a form to the route of this event. */
  formOrigins(event: BffEvent): readonly string[];
  /** A new response that also carries the cookies and the headers set during the request. */
  written(event: BffEvent, response: Response): Response;
  /**
   * Forgets the headers set for a body that is not sent: content-disposition, content-encoding, content-length,
   * content-type and etag.
   */
  dropBodyHeaders(event: BffEvent): void;
}

export type LocaleMiddleware = (request: Request, resolve: (args: { request: Request; locale: string }) => Promise<Response>) => Promise<Response>;

export function createRunner(config: BffConfig, adapter: Adapter, middleware?: LocaleMiddleware) {
  const steps = createRequestSteps({ config }, { formOrigins: (event) => adapter.formOrigins(event) });

  async function run(event: BffEvent, route: BffHandler): Promise<Response> {
    const state = await steps.openRequest(event);
    if (state instanceof Response) return state;

    const render = async (request: Request, uiLocale: string | undefined) => {
      const failed = await steps.resolvePresentation(state, uiLocale);
      if (failed) return failed;
      let response: Response;
      try {
        response = await route(routeEvent(state, request));
      } catch (error) {
        adapter.dropBodyHeaders(event);
        response = errorResponse(error instanceof PageNotFoundError ? new AppError('Bff.RouteRejected', 404) : error, event);
      }
      return steps.finishResponse(state, adapter.written(event, response));
    };

    if (!middleware) return render(event.request, steps.storedLocale(state));
    let response: Response;
    try {
      response = await middleware(localeRequest(state), ({ request, locale }) => render(request, locale));
    } catch (failure) {
      if (state.rendered) throw failure;
      return steps.localeFailed(state, failure);
    }
    // The middleware answered by itself, a locale redirect for one.
    return state.rendered ? response : steps.finishResponse(state, adapter.written(event, response));
  }

  return (event: BffEvent, route: BffHandler): Promise<Response> => run(event, route).catch((failure) => steps.requestFailed(event, failure));
}
```

The steps take the options of [`createHandle`](hooks.md), but `paraglide`, `pageMarkup` and `omittedPlaceholders`.

- **Finished answers.** What `openRequest`, `resolvePresentation`, `localeFailed` and `requestFailed` answer is final.
  Every other answer goes through `finishResponse` once, with its cookies already on it: a cookie forces `no-store`.
- **Forms.** SvelteKit refuses the forms of other sites before its hooks run. Unless your framework does, pass
  `formOrigins`; without the second argument the steps check no form. With `crossOriginWrites`, list the callback paths
  there too.
- **Replaced requests.** Hand the route `routeEvent(state, request)`: it keeps the abort signal of the original.
- **Honeypot.** After `openRequest`, call the function of `createHoneypot` from `/honeypot`. When it names an entry and
  you set `answer`, send that answer through `finishResponse`, without `resolvePresentation`.
- **Realtime.** Before `openRequest`, call `connect` of `createRealtimeGate` from `/realtime` and send what it answers as
  it is. It runs before the steps and checks the host itself: give it the same `hostCheck` and `trace` as the steps, and
  call it inside the same `catch`. Mount `prepare` as a `POST` route.
- **WebSocket.** The gate relays by itself on Workers. On Node it needs a sink, a `RealtimeUpgradeSink` on
  `event.platform.req` under `realtimeSinkKey`, set by the code that owns the server's `upgrade` event. That code is in
  the SvelteKit package (`/node-server`), not in the core. Without it the gate answers 404.

Your server also limits the body of a request. The web handler stops at 512 KiB, or at the route's `bodyLimit`; the
steps set no limit of their own. Fail the read with `new AppError('Bff.InputTooLarge', 413)`: any other error of the
stream becomes a 500. For `HEAD`, run the `GET` route with the method unchanged and cancel the body.

## Pages and presentation

The steps decide the locale and time zone. Drawing the page is yours:

- Read `presentationInForce(state)` while you write the page, not earlier: the account may change it while the route
  runs, with `presentation: { account: true }` (`adoptAccountPresentation`).
- On a public route (`state.policy.visibility`), render from the URL alone. No cookie, header or session of the visitor
  may reach the markup, or a shared cache serves it to everyone.
- `robotsMeta(state.policy)` of `@tasselli/seo/policy` is the robots meta tag. In a localized table, match your router on
  what `reroute(table)({ url })` answers, or on the path itself when it answers nothing.
- `seo()` of `/head` and `headTags` give the head as data. A `PageNotFoundError` is a 404.

## Errors

Core code throws `AppError` or returns a `Response`; it never calls a framework. `errorResponse` of `/transport` turns
what a route threw into the JSON envelope the browser client reads, and logs an unexpected error without its message.
Do not answer an error with its text. `requestFailed` is for a step that threw.

The answer to an error replaces the one the route was writing. Drop the headers set for that body, as
`dropBodyHeaders` does above, or the browser reads JSON under the wrong type, length or encoding. The cookies and the
other headers stay. The example answers every error as JSON: for a route that is a page, draw your error page there.

## Streams and requests that end early

- Send the body as it comes. The event streams of notifications and presence need their headers flushed before the
  first event.
- When the browser leaves, abort `request.signal` and cancel the response body. An open stream ends on the cancel;
  [a route with `abortWithRequest` and a download](runtimes.md#request-signal) stop on the signal.
- On Workers, give `createBff` and the honeypot the `waitUntil` of `cloudflare:workers`, so work that outlives the
  request finishes. See [the runtimes guide](runtimes.md).
- On Node, `createNodeListener` of `/node` flushes, aborts and cancels for a handler of standard requests, and
  `nodeHubConnector` is the upstream of the event streams.

## The `development` condition

`@tasselli/bff/context/development` holds the store of a development server only under the export condition
`development`. If your tool loads the core without that condition, give your package a subpath of its own: under
`development` it exports from `@tasselli/bff/context/development/store`, and under `default` a function that throws.
The subpath `/store` has no condition, so that default is the barrier that keeps the store out of production. The other
one stays: the context layer answers 503 with this store unless the public origin is on this machine.

## One copy of the core

The core keeps private state per context layer, session and elevation. Make `@tasselli/bff` a dependency with an exact
version, and check that the bundle of your product holds it once: an object of another copy is refused with a
`TypeError`. `sealedContext()` and `fileContextStore()` of another copy are not refused: a session over them loses
checks, and the store does not find the sessions written before.

## The browser: what you get

`createClient()` of `@tasselli/presentation/client` calls the BFF: CSRF, request ids and typed failures. Realtime,
presence and search have their clients next to it, and `/accessibility` applies a person's preferences.

`@tasselli/ui-core` holds no component. Bind its state to a signal, a ref or `useSyncExternalStore`:

```ts
import { createClient, type ClientOptions } from '@tasselli/presentation/client';
import { resolveUiContext, type UiContext } from '@tasselli/ui-core/context';
import { createToaster, type ToastRecord, type Toaster } from '@tasselli/ui-core/toast';

/** What a component reads with no provider above it. Every request on a server shares it, so it holds nothing. */
export const defaults = resolveUiContext(() => ({}), undefined, true);

/** The root provider of one application. `state` is what the server read for this page, if it renders one. */
export function createAppContext(state: ClientOptions['state']): UiContext {
  const client = createClient({ state });
  const toaster = createToaster();
  return resolveUiContext(() => ({ client, toaster }), undefined);
}

/** `set` is the setter of your framework's reactive value. Answers the function that stops. */
export function bindToast(toaster: Toaster, set: (record: ToastRecord | undefined) => void): () => void {
  set(toaster.current());
  return toaster.subscribe(() => set(toaster.current()));
}
```

The client keeps the CSRF token and the person of one page: never make it, or a toaster, at module scope on a server. A
nested provider passes its parent to `resolveUiContext`.

The `current()` of the toaster, the feed and a confirmation answers the same object until something changes, as
`useSyncExternalStore` needs. Subscribe to the feed before you rely on its `current()`. The `snapshot` of the accessibility editor is new on every read: keep what `onChange` gives.

| Subpath | What it holds | How you watch it |
| --- | --- | --- |
| `/toast`, `/notifications` | The toaster and the notification feed | `subscribe`; the feed also needs `start()` |
| `/confirmation` | The flow of one confirmation dialog, held actions included | `subscribe` |
| `/preferences` | The editor behind the accessibility panel | The `onChange` option, then `start()` once |
| `/approval` | The wait for an approval on another device | Callbacks |
| `/session-end` | The watch over the end of a session | Callbacks, then `start()`, which answers the function that stops |
| `/stepup`, `/passkeys`, `/ceremony` | The operations of the ceremonies, the WebAuthn codecs and the failure texts | Functions |
| `/confirm`, `/focus`, `/shortcuts`, `/link`, `/email-code`, `/isolate` | Rules and helpers of single controls | Functions |
| `/context` | What a provider gives its components, and `resolveUiContext`, which joins nested ones | Getters |
| `/messages`, `/messages/it` | The `kit` catalog and `createTranslate` | |
| `/webhooks`, `/workflows` | Types and calls of those screens | |

## The browser: what you draw

Every component: dialogs, fields, tables, sign-in, step-up, security, accessibility, notification, webhook, workflow and
command palette screens. The core holds the state listed above. The rest of the flow of a screen is in its Svelte
component: read it there, in `packages/tasselli-sveltekit-ui`.

- `/theme.css` holds only the `--kit-*` custom properties, with their dark, contrast and motion variants. The styles of
  the classes are in the Svelte components, so you write yours on the same properties.
- Focus, keyboard and announcements are yours too. [The primitives](ui.md), [the sign-in screens](ceremonies-ui.md),
  [the notification screens](notifications-ui.md), [the command palette](search-ui.md), [webhooks](webhooks.md) and
  [workflows](workflows.md) are the guides of those screens.
- The palette's dialog needs the class `paletteDialogClass`, or the shortcuts stop while it is open.
- Call `captureLinkToken` of `/link` before your router reads the address, so that no token of an emailed link stays in it.

## What is internal and may change

- What no `exports` entry names, such as `@tasselli/bff`'s `src/internal`. The marks under `Symbol.for` are the core's.
- `@tasselli/ui-core/qr`, `/workflow-definition` and `/workflow-diagram`, marked `@internal`.

## Prove your adapter

The packages publish no conformance suite, and their tests are not on npm. The ones below are in the repository, written
against the web handler, the steps and SvelteKit: copy their cases and point them at your adapter.

| From | What it proves |
| --- | --- |
| `packages/tasselli-bff/src/web.test.ts` | The four rules of the event, and a hostile request for each rule of a server: host, forms, paths, bodies, cookies |
| `packages/tasselli-bff/src/hooks.test.ts` | The three steps on an event made by hand |
| `packages/tasselli-sveltekit-bff/src/hooks-order.test.ts` | The order of the checks |
| `packages/tasselli-bff/src/web-cookies.node.test.ts`, `web-node.node.test.ts` | Cookies, and a `node:http` server: bodies, disconnects, `HEAD` |
| `fixtures/web-app/parity-node.mjs`, `parity-workers.mjs` | One table of requests sent to the SvelteKit build and to another server, compared by `parity.mjs` |
| `fixtures/web-app/dropped-smoke.mjs` | Requests that end early, in workerd |
| `contract/web-handler.contract.test.ts` | Sign-in, refresh in two tabs, step-up, a confirmed and a retried write against a real Tasselli host (`npm run test:contract`) |

For components, the tests of `packages/tasselli-sveltekit-ui` and `fixtures/ui-site/tests` list the behavior to
reproduce; `packages/tasselli-ui-core/test/fixtures.ts` has a fake client.
