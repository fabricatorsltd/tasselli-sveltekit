# @tasselli/bff

Server core of the BFF for products on Tasselli: configuration, trace, transport, the sealed context, sessions, CSRF,
step-up, the login and security ceremonies, realtime hubs, notifications, webhooks, workflows and search. It works on
standard `Request` and `Response` objects. No framework is a dependency, a peer or a type of this package.

A product on SvelteKit installs `@tasselli/sveltekit-bff`, which brings this package, exports the same names under the
same subpaths with their types bound to `RequestEvent`, and adds the handles, `/input` and `/node-server`. This one is for
authors of a kit for another framework.

Requirements: Node 22.17 or later, or Cloudflare Workers. ESM only; import by subpath. All Kit packages share one version;
pin it exactly. The types of `/node` name those of `@types/node`.

## The request

Every function takes a `BffEvent`, exported by the root entry: SvelteKit's `RequestEvent` is one. The types that name the
event take it as their last type parameter. An adapter for another server keeps four rules:

- One `cookies` object for the whole HTTP request, also when the event is copied: the state of a request is keyed by it.
- `cookies.get` sees what `set` and `delete` did earlier in the same request.
- The members survive `{ ...event }`: own properties, not those of a prototype.
- The cookie methods work when they are called through an object derived from `cookies`.

## What differs from the SvelteKit package

- `/hooks`: `createRequestSteps(options)` gives the steps that `createHandle` runs around `resolve`: `openRequest`,
  `resolvePresentation` and `finishResponse`.
- `/honeypot`: `createHoneypot(options)` answers the decoy entry that an event hit. `/realtime`: `createRealtimeGate(bff,
  options)` gives `connect` and `prepare`.
- `/node` (Node-only): `nodeHubConnector`, the upstream of the event streams on Node, and `nodeUnsubscribeForwarder(options,
  clientAddress)`, the forwarder of one-click unsubscribe requests.
- `/testing` has no request event: build one for your framework.
- `/context/development` holds the store of a development server only under the export condition `development`; elsewhere
  its function throws. `/context/development/store` is that store without a condition, for a kit that has a condition of
  its own. The context layer answers 503 with it unless the public origin is on this machine.

## One copy

The package keeps private state for each context layer and session. A layer or a session made by another copy of it is
refused with a `TypeError` when something is made from it. The errors of another copy are recognized.

The [README of the SvelteKit package](../tasselli-sveltekit-bff/README.md) describes each subpath with examples.
