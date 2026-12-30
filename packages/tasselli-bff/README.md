# @tasselli/bff

Server core of the BFF for products on Tasselli: configuration, trace, transport, the sealed context, sessions, CSRF,
step-up, the login and security ceremonies, realtime hubs, notifications, webhooks, workflows and search. It works on
standard `Request` and `Response` objects. No framework is a dependency, a peer or a type of this package.

A product on SvelteKit installs `@tasselli/sveltekit-bff`, which brings this package, exports the same names under the
same subpaths with their types bound to `RequestEvent`, and adds the handles, `/input` and `/node-server`. This one is for
an application without a framework on its server, through `/web`, and for authors of a kit for another framework.

Requirements: Node 22.17 or later, or Cloudflare Workers. ESM only; import by subpath. All Kit packages share one version;
pin it exactly. The types of `/node` name those of `@types/node`.

## Without a framework

`/web`: `createWebHandler(options)` serves the BFF as `handle(request, platform)`, on Node and on Workers, with the checks
that the SvelteKit adapter and SvelteKit itself make. `bffRoutes(bff)` lists the routes of the ceremonies, and
`notificationWebRoutes`, `presenceWebRoutes`, `searchWebRoutes`, `webhookWebRoutes` and `workflowWebRoutes` those of each
feature. `/node` has `createNodeListener(handle, { origin })` for a `node:http` server and `unsubscribeRoute(options)`.

```ts
const handle = createWebHandler({ config, clientAddress, routes: [...bffRoutes(bff), { method: 'GET', path: '/api/orders/{id}', handler: readOrder }] });
```

See the [guide of the web handler](../../docs/content/web-handler.md).

## The request

Every function takes a `BffEvent`, exported by the root entry: SvelteKit's `RequestEvent` is one. The types that name the
event take it as their last type parameter. An adapter for another server keeps four rules:

- One `cookies` object for the whole HTTP request, also when the event is copied: the state of a request is keyed by it.
- `cookies.get` sees what `set` and `delete` did earlier in the same request.
- The members survive `{ ...event }`: own properties, not those of a prototype.
- The cookie methods work when they are called through an object derived from `cookies`.

## What differs from the SvelteKit package

The [guide for authors of a kit](../../docs/content/kit-authors.md) says what an adapter supplies, and in which order.

- `/hooks`: `createRequestSteps(options)` gives the steps that `createHandle` runs around `resolve`: `openRequest`,
  `resolvePresentation` and `finishResponse`. An adapter also calls `localeRequest(state)`, the request for the locale
  middleware of the host; `routeEvent(state, request)`, the event for the route with the request that middleware handed on;
  and `presentationInForce(state)`, the presentation to fill the page with, read while the page is written because the
  account may change it while the route runs. An adapter whose server does not check the origin of a form, as SvelteKit
  does, passes `{ formOrigins }` as the second argument: `openRequest` then refuses one from elsewhere.
  `requestFailed(event, failure)` is the finished 500 for what the steps themselves throw.
- `/honeypot`: `createHoneypot(options)` answers the decoy entry that an event hit. `/realtime`: `createRealtimeGate(bff,
  options)` gives `connect` and `prepare`.
- `/node` (Node-only): `nodeHubConnector`, the upstream of the event streams on Node, and `nodeUnsubscribeForwarder(options,
  clientAddress)`, the forwarder of one-click unsubscribe requests. `checkNodeUnsubscribeOptions(options)` throws for the
  options the forwarder refuses: an adapter calls it before its server listens.
- `/testing` has no request event: build one for your framework.
- `/context/development` holds the store of a development server only under the export condition `development`; elsewhere
  its function throws. `/context/development/store` is that store without the condition, for a kit that wraps it. It has one
  barrier: the context layer answers 503 with it unless the public origin is on this machine. The wrapper must keep the
  other one, a subpath that leads to this store only under the condition `development`.

## One copy

The package keeps private state for each context layer, session and elevation. One made by another copy of it is refused
with a `TypeError` when something is made from it. The errors of another copy are recognized.

`sealedContext()` and `fileContextStore()` of another copy are not refused, so make them with the same copy too. A session
over such a strategy does not know the names of its session cookies and loses the checks built on them. Such a store gets
other file names, so the sessions stored before are not found, and it keeps the record of a browser without a session for
the whole `pruneAfterMs`.

The [README of the SvelteKit package](../tasselli-sveltekit-bff/README.md) describes each subpath with examples.
