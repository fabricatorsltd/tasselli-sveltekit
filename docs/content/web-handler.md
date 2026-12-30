# Serve the BFF without a framework

An application built to static files, with React, Vue or no framework at all, needs a small server for its BFF.
`createWebHandler` from `@tasselli/bff/web` is that server on standard `Request` and `Response` objects. It runs the same
checks, in the same order, as [the hooks of the SvelteKit package](hooks.md), and the browser calls it with the same client.
A product on SvelteKit does not need it. For a kit on another framework, see [the guide for its authors](kit-authors.md).

It is new after 0.10.0, and runs on Node and on Cloudflare Workers.

## Make the handler

```ts
// bff.ts
import { createBff } from '@tasselli/bff';
import { bffRoutes, createWebHandler } from '@tasselli/bff/web';
import type { NodePlatform } from '@tasselli/bff/node';

const bff = createBff({ config, store, providers, ceremonies });

export const handle = createWebHandler<NodePlatform>({
  config,
  clientAddress: (_request, { req }) => req.socket.remoteAddress,
  routes: [
    ...bffRoutes(bff, { callbacks: { google: '/auth/oidc/callback/google' } }),
    { method: 'GET', path: '/api/orders/{id}', handler: readOrder },
  ],
});
```

`handle(request, platform)` answers a `Response`, or `undefined` for a path outside `/api` that has no route: the host serves
its files then. `platform` is whatever the host has for its request; `clientAddress`, the configuration and the routes
read it, as `event.platform`.

| Option | Meaning |
| --- | --- |
| `config` | The configuration function, as for `createBff` |
| `routes` | The list of routes. An invalid one, or two for one method and path, throws at the start |
| `clientAddress` | Required: [the address of the client](#the-address-of-the-client) |
| `apiBase` | `/api` by default. Every path under it gets an answer, a JSON 404 for an unknown one |
| `policy` | The [indexing policy](indexing.md) that `createHandle` takes as `routes`. Every route is private by default |
| `honeypot` | The options of the [honeypot](honeypot.md) without `config`. The decoy paths need no route |
| `crossOriginWrites`, `hostCheck`, `trace`, `presentation`, `securityHeaders`, `errorPage`, `publicCacheControl` | As for [`createHandle`](hooks.md) |

## Routes

A route is `{ method, path, handler }`. A path is made of plain segments and `{name}` segments, and each name is in
`event.params`, decoded once. A plain segment goes before a `{name}`, whatever the order of the list. A `GET` route also
answers `HEAD`. A path with a trailing slash, an empty segment, an encoded slash or an invalid escape matches no route.

`bffRoutes(bff, options)` lists every operation of the ceremony table, `/state`, `/cancel` and the navigation and callbacks
of a provider sign-in. `callbacks` gives the path of each provider by its id, `sharedCallback` the one that names no
provider, and `ownCallback: true` serves the [return address of its own](ceremonies.md) of each provider. A provider
without a path throws.

`notificationWebRoutes`, `presenceWebRoutes`, `searchWebRoutes`, `webhookWebRoutes` and `workflowWebRoutes` do the same for
those features. Each answers a plain list, so filter out what the product does not serve.

| Answer of the handler | When |
| --- | --- |
| 403 `Bff.CsrfRejected` | A form from [another origin](#forms-and-writes-from-another-origin) |
| 404 `Bff.RouteRejected` | An unknown path under `apiBase` |
| 405 `Bff.MethodNotAllowed` | A method the path does not have; `Allow` lists those it has |
| 413 `Bff.InputTooLarge` | A body over the limit of the route |
| 421, 503 | The host or the configuration, [as in the hooks](hooks.md) |
| 500 `Bff.Unexpected` | An error the route did not expect. The log has it with the trace id; the answer has only the id |

A route reads at most 512 KiB of a body. Set `bodyLimit`, in bytes, on one that [takes a file](transport.md#uploads): the
`maxBytes` of the upload at least, and a little more for a form with other fields.

`event.cookies.set` makes a cookie `HttpOnly`, `Secure` and `SameSite=Lax` unless told otherwise, and needs a `path`.

## Forms and writes from another origin

A `POST`, `PUT`, `PATCH` or `DELETE` with a form content type, or with none, must come from the public origin. A missing
`Origin` and `null` are refused. The callbacks of `bffRoutes` also take the origins of their own providers, no other
provider's. `formOrigins` on a route does the same for a form that another site posts by design; it needs a path without
parameters. On these paths every write is held to those origins, whatever its content type.

A JSON write is held by the CSRF token of the BFF on every operation. A route of the product that changes something calls
`bff.session.admitWrite` too, or the handler gets `crossOriginWrites: []`, which refuses every write from another
origin before a route runs. The callbacks need not be listed there.

## The address of the client

The backend limits sign-in attempts by the address of the client. The handler reads no header for it, because a header the
client can write is an address the client can choose.

- Node without a proxy: `req.socket.remoteAddress`.
- Node behind a proxy: the header the proxy overwrites, and nobody but the proxy may reach the port. With
  `X-Forwarded-For`, take the entry that your own proxy appended, counting from the right, never the first.
- Workers: `request.headers.get('cf-connecting-ip') ?? undefined`.

## Node

```ts
// server.ts
import { createServer } from 'node:http';
import { createNodeListener } from '@tasselli/bff/node';
import { handle } from './bff.ts';

const listener = createNodeListener(handle, { origin: 'https://app.example' });
createServer((req, res) => listener(req, res, () => serveFile(req, res))).listen(3000, '127.0.0.1');
```

`origin` is the public origin; the listener builds the address of the request from it and leaves the `Host` header to the
host check. What the handler leaves goes to the third argument, as in Express; without one the answer is an empty 404.
That 404, the 400 of a target that is not a path and the 500 of a listener that failed are empty and `no-store`, without the
other headers of the handler.
The handler sets no time limit for a slow client: `requestTimeout` and `headersTimeout` of the server and the limits of the
proxy do.

The [one-click unsubscribe](notifications.md) of a mailbox provider is a route here: add
`unsubscribeRoute({ config })` from `@tasselli/bff/node` to `routes`. It is the only route without a check of the origin.

## Cloudflare Workers

```ts
export default {
  fetch: async (request: Request, env: Env): Promise<Response> =>
    (await handle(request, { env })) ?? env.ASSETS.fetch(request),
};
```

Set `hostCheck: 'url'`, `trace: { trust: 'cf-ray' }` and the `clientAddress` above, and `run_worker_first` on the assets so
that a file never hides a route. Give `createBff` the `waitUntil` of `cloudflare:workers`, as in
[the runtimes guide](runtimes.md): a request that ends early then finishes the renewal of its session. The one-click
unsubscribe stays a [Worker of its own](notifications.md#cloudflare-workers).

## The files

The handler serves no files and puts its headers only on its own answers. The host sets those of the pages. A start for the
`Content-Security-Policy` of an application whose scripts and styles are files of its own origin:

```text
default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'
```

Send `X-Content-Type-Options: nosniff` and a `Referrer-Policy` with it.

In the browser, `createClient` of `@tasselli/presentation/client` calls these routes on the same origin.

## What it does not do

- It relays no WebSocket: a [realtime hub](realtime.md) needs the SvelteKit package. The event streams work.
- It has no option for the middleware of a message library.
- It has no rate limit, like the rest of the Kit: [limit the requests of a client](session.md#limit-the-requests-of-a-client)
  in front of it.
