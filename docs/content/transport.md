# Call the backend through the transport

`@tasselli/sveltekit-bff/transport` is the only way BFF code reaches the backend. It builds every request
from scratch, accepts only the routes the product registers, and turns backend answers into typed results or
`AppError`s. It is runtime-neutral: it never calls the global `fetch` itself, only the send port.

## Create the transport

```ts
// src/lib/server/bff.ts
import { createTransport } from '@tasselli/sveltekit-bff/transport';

export const transport = createTransport({
  config, // from bffConfigFromEnv or bffConfigFromBindings
  routes: [
    { method: 'GET', path: /^\/orders$/, query: /^\?page=[0-9]{1,4}$/ },
    { method: 'GET', path: /^\/orders\/[0-9a-f-]{36}$/ },
    { method: 'POST', path: /^\/orders$/, idempotent: true },
    { method: 'POST', path: /^\/orders\/[0-9a-f-]{36}\/cancel$/, bodyless: true },
  ],
});
```

| Option | Default | Purpose |
| --- | --- | --- |
| `config` | required | The `config(event)` function |
| `routes` | required | Route matchers; anything else answers 404 `Bff.RouteRejected` without reaching the backend |
| `send` | the configured backend: global `fetch` against `BACKEND_ORIGIN`, or the binding `BACKEND_BINDING` names | The send port: `(event) => ({ origin, fetch })`; a custom one replaces the configured backend |
| `bindings(event)` | none | Returns the platform bindings, where the default send port finds the binding `BACKEND_BINDING` names; on Workers `() => env` |
| `idempotency.header` | `Idempotency-Key` | The header an idempotent route receives |
| `headers` | Tasselli names | Rename `bffSecret`, `clientIp`, `traceSecret`, `traceparent`, `locale`, `timeZone`, `actionExpected`, `actionTicket` |
| `responseHeaders` | `content-type`, `retry-after`, `content-disposition`, `location`, `server-timing` | Upstream headers passed to the browser; `set-cookie` throws `TypeError` at creation, since backend session cookies never reach the browser |
| `extraHeaders(event, request)` | none | Product headers (a team or mode header); they cannot replace a Kit header |
| `presentation(event, settings)` | the chosen language and the resolved zone | What to send as `x-locale` and `x-timezone` |
| `timeoutMs` | 30000 | After it, 503 `Bff.BackendUnavailable` |
| `uploadBudgetBytes` | 64 MiB on Workers, 256 MiB on Node | The memory [uploads](#uploads) may take together |
| `observe(observation)` | none | Called once per call with its route name, method, status, outcome, duration and trace ids; see [observe backend calls](observability.md) |

A route matcher is `{ method, path, name?, query?, idempotent?, confirmable?, bodyless?, redirect?, conditional?, errorUserId?, errorFields?, timeoutMs?, abortWithRequest?, download?, upload? }`.
`name` labels the route in `observe` reports: 1 to 64 characters of `a-z`, `0-9`, `.`, `_` and `-`, starting with a
letter, or, when `observe` is set, `createTransport` throws. `path` and `query` must be anchored (`^...$`),
or `createTransport` throws, and each must match the whole path or query: `/^\/orders|\/invoices$/` admits `/orders` and
`/invoices` and nothing longer. Without `query`, a request with a query string is rejected. Methods are `GET`, `POST`,
`PUT`, `PATCH` and `DELETE`.

From 0.4.4, `timeoutMs` on a route replaces the transport's for that route, from 1 ms to 10 minutes, for a slow call such as an
import:

```ts
{ method: 'POST', path: /^\/directory\/import$/, timeoutMs: 5 * 60_000 },
```

<a id="route-options"></a>From 0.8.0, `abortWithRequest: true` aborts the upstream fetch when the browser abandons its request
(`event.request.signal`), as well as on the timeout, so the backend sees its request aborted and stops the work; `searchRoutes`
sets it on the search route. The call's observation reports such an abort as `aborted`, never as `timeout`. It does
something only on a runtime that aborts `request.signal` when the client disconnects ([runtimes](runtimes.md#request-signal)).

`download: true` makes a success answer of the route [a file](#files), and `upload` lets the route [take one](#uploads).

The runtime and any proxy in front keep their own limits: Node's `fetch` gives up after five minutes without an
answer. The backend may finish a write after the BFF answered 503, so make a slow write safe to repeat.

## Reach the backend through a binding

On Cloudflare Workers the backend can stay off the public Internet behind a service binding or a VPC binding.
Name the binding in `BACKEND_BINDING` and pass the bindings to the transport (or to `createBff`):

```ts
import { env } from 'cloudflare:workers';

export const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env }); // APP_BACKEND_BINDING=BACKEND
export const transport = createTransport({ config, bindings: () => env, routes });
```

Every request then goes to `env.BACKEND.fetch` with the same route allowlist, headers, trace and redirect handling
as on the network; the global `fetch` is never used. A binding that is missing or has no `fetch` answers 503
`Bff.InvalidConfiguration`, never falls back to the network, and logs the binding name. `Origin` still carries the
public origin, so the backend's origin checks and the BFF's own CSRF and `Host` checks are unchanged.

The request URL needs an origin even through a binding. Without `BACKEND_ORIGIN` it is `https://backend.invalid`,
a reserved name that never resolves, and the `Host` the backend sees is `backend.invalid`. A service binding to a
Worker routes by the binding and ignores it. A VPC binding takes the scheme (`http` or `https` between the tunnel and
the service) and the `Host` and TLS server name from the URL, so set `BACKEND_ORIGIN` to the name the backend
answers to, for example `https://api.internal` for a host that checks its allowed hosts. With a binding,
`BACKEND_ORIGIN` may be `http:`; without one it must be `https:`. The send port behind a binding has no `dispatch`,
so the attested retry of an undispatched elevation is not available there; a product that needs it supplies a custom
`send` with `dispatch`, which takes precedence over the binding. Over `http:` the BFF secret and the session
cookies cross the private network between the tunnel and the service in clear; prefer `https:` there. A `Location` naming either origin is removed
before it reaches the browser.

### Tell the backend the public address

A backend reached over `http:` sees a plain HTTP request, and Tasselli refuses a session there. Only a pipeline behind
`UseTasselliOidcBff` does without this setting: once it accepts the BFF, it sets HTTPS and the public host itself. With
`FORWARD_PUBLIC_ORIGIN=true` every request the Kit builds for the backend (the transport, the realtime relay, the
notification and presence streams, the unsubscribe Worker) carries `X-Forwarded-Proto: https` and `X-Forwarded-Host` with
the host of `PUBLIC_ORIGIN`, and its port when it has one.

The values come from the configuration. Nothing the browser sends is read, `extraHeaders` cannot set either name, and with
the setting on a session strategy that sets one is refused. Without `BACKEND_BINDING` the configuration refuses the
setting: on the network the backend has an HTTPS address of its own.

ASP.NET Core believes these headers only from an address it was told to trust:

```csharp
app.UseForwardedHeaders(ClientIpExtensions.CreateForwardedHeadersOptions(options =>
{
    options.KnownProxies.Clear();     // both lists start with loopback
    options.KnownIPNetworks.Clear();
    options.KnownProxies.Add(IPAddress.Parse("10.0.0.5")); // where the tunnel connects from
    options.AllowedHosts.Add("app.example");
}));
```

- Put it first in the pipeline, before anything reads the scheme or the host.
- `CreateForwardedHeadersOptions` leaves out `X-Forwarded-For`: the client address keeps coming with the BFF secret. Leave
  `ASPNETCORE_FORWARDEDHEADERS_ENABLED` off, because it trusts every sender.
- **The BFF secret does not protect these two headers**, since they are read before it. Whoever can connect from the
  trusted address can claim HTTPS, so that address must belong to the tunnel alone and the port must be closed to everyone
  else.

Outside `UseTasselliOidcBff`, a backend that does not trust the hop sees HTTP and refuses the session. The hop stays readable on the private network, so
`https:` is still better.

## Attest a local dispatch refusal

A server send target may add a trusted `dispatch(url, init, notDispatched)` function alongside `origin` and `fetch`.
`/transport` exports the `Dispatch` function type and the `NotDispatched` token type.
`dispatch` is a reserved send-target field. It replaces `fetch` for all traffic to that target, including paths
the adapter does not gate. The adapter must deliver the supplied URL and request unchanged or return the exact
`NotDispatched` token the Kit supplied for this attempt. Return it only when nothing reached the network, a service
binding or any queue, including redirects and intermediary retries, and the attempt cannot be sent later. After
handoff, return the Web `Response` or propagate the failure. A thrown value, a token from another attempt, an HTTP
answer or an ambiguous delivery outcome cannot authorize a retry. Keep this decision in trusted server code.
Never catch a fetch, network, binding or queue error and return the token. Return it only from a path that
never called a send primitive for that attempt.

The retry is immediate, with no backoff. It only helps when the local admission decision can change within
the same request. Rate limiters, circuit breakers and maintenance flags that keep the same decision gain
nothing from a second check.

An elevation exchange with a held proof and a string binding may make one additional dispatch attempt under
the same deadline. The Kit rechecks the original proof and binding and preserves the method, destination, headers (including the trace
span) and body. The recheck sees the context opened by this request. The backend validates the frozen binding
if another process has rebound the session. An exhausted dispatch or ambiguous result follows the existing error and reconciliation path.
Calls without a bound held proof and writes using a proof header have no dispatch retry.

## Send a request

```ts
import { errorResponse } from '@tasselli/sveltekit-bff/transport';

export const GET: RequestHandler = async (event) => {
  try {
    const result = await transport.upstream<OrderEnvelope>(event, `/orders/${encodeURIComponent(event.params.id)}`);
    return json(result.data.value);
  } catch (error) {
    return errorResponse(error, event);
  }
};
```

Encode every value that comes from the page's address, as above. A path with a character it may not hold, such as a
space, a quote or an accented letter, is refused with 404 `Bff.RouteRejected`.

`upstream(event, path, { method, query, body, rawBody, contentType, idempotencyKey, headers, onResponse, onError })`
returns `{ status, data, headers, upstreamHeaders, location }`. `data` is the parsed JSON body (null when empty or not
JSON); no other body is given, except as the `file` of a route marked [`download`](#files); `headers` holds only the allowlisted headers for the
browser; `upstreamHeaders` is the raw answer, for Kit strategies only, never to be forwarded. A
`Location` that names the send port's origin or the configured backend origin, or is relative to them, is removed
from `headers`.
`headers`, `onResponse` and `onError` are for Kit strategies: `onResponse(headers, status)` sees every answer, a
failure included, before its body is read, so cookie deletions on an error answer are applied; an `AppError` it
throws fails the call. `onError(data, status)` sees the parsed body of a failure before the `AppError` is thrown, for
members the error does not carry (the registration handle of `AccountNotLinked`). Product code calls the session
functions of [`/session`](session.md) instead, which use them.

Redirects are never followed (`redirect: 'manual'`). A 3xx answer fails closed with 502 `Bff.InvalidBackendResponse`
unless its route is marked `redirect: true`; then the result carries the status and the raw `Location` in
`location` (null on any other answer). Validate it before use: it is the backend's word, and the ceremonies accept
one only from an OIDC begin route (checked against the provider's hosts) and an OIDC callback (a local path).
Conditional reads are per route. A GET route marked `conditional: true` takes `ifNoneMatch`, one entity tag the
caller holds (`"..."` or `W/"..."`, at most 200 visible characters), sent as `If-None-Match`; `session.call(event,
context, path, { ifNoneMatch })` passes it through. A bodyless 304 to that call reaches the caller as `status: 304`
and `data: null`, so it keeps its prior copy; the answer's well-formed `ETag` is in `etag` (null on other routes or
when malformed). A validator for a route that does not declare it fails with 503 `Bff.InvalidConfiguration` and sends
nothing; a malformed one answers 400 `Bff.InvalidInput`. A 304 to a call that sent no validator, a 304 with a body
and a 304 on any other route answer 502 `Bff.InvalidBackendResponse`. Neither strategies nor `extraHeaders` may set
`If-None-Match`, `If-Match` or the other conditional headers. The tag is the backend's: key what you hold by route,
locale and app version, so a catalog of one language or release is never revalidated with another's tag.

<a id="write-preconditions"></a>Write preconditions are per route too. A write route marked `conditional: true` takes
`ifMatch`, the one entity tag of the version the person edited, sent as `If-Match`, so a backend that honors it refuses
the write with 412 when somebody else changed the resource meanwhile:

```ts
{ method: 'PUT', path: /^\/orders\/[0-9a-f-]{36}$/, conditional: true },

const saved = await session.authenticatedUpstream(event, context, `/orders/${id}`, { method: 'PUT', body, ifMatch: tag });
```

- The 412 is an `AppError` with the backend's code (`Backend.RequestFailed` without one). The session goes on, and
  nothing is sent again. `stepUpWrite` takes `ifMatch` too: a proof that went out with the write stays spent, since the
  host reads it before the write runs, and a held proof the write did not send is left alone.
- `ifMatch` for a route that does not declare it, or for a GET, fails with 503 `Bff.InvalidConfiguration` and sends
  nothing. A malformed tag, a list, `*` and a weak tag (`W/"..."`) answer 400 `Bff.InvalidInput`: `If-Match` compares
  strongly, so a weak tag never matches. A proxy that compresses answers may weaken the backend's tags on the way.
- A repeat the session makes by itself, after a refresh or a CSRF recovery, carries the same tag.
- The answer's own `ETag` is in `etag`, for the next write.

In the ceremony table the page sends the tag as a field, `field.ifMatch()`; see
[a write on a known version](ceremonies.md#a-write-on-a-known-version).

A GET with a body throws `TypeError` before anything is sent. A JSON `body` is serialized; `rawBody` is sent as is with `contentType`; the bytes of a file
go only to a route with [`upload`](#uploads). An
`idempotencyKey` (16 to 128 characters of `A-Z a-z 0-9 _ -`) is sent only to routes marked `idempotent` or `confirmable`, and left out on
any other: `requireIdempotent: true` makes such a call fail with 503 `Bff.InvalidConfiguration` and send nothing instead.
In the ceremony table a page may choose the key itself, `field.idempotencyKey()`; see
[a key the page chooses](ceremonies.md#a-key-the-page-chooses).
`confirmable` is Tasselli 0.34's [confirmable product write](ceremonies.md#confirm-a-product-write): the `ceremonyTable` sets it on the route of a `confirm` entry, and only such a route may carry `actionExpected: true` (`X-Tasselli-Action-Expected: 1`, the host's guard for a first call that has no ticket yet) and `actionTicket` (`X-Tasselli-Action-Ticket`, one verified ticket of 22 characters, a dot and 43). On any other route either one fails the call with 503 `Bff.InvalidConfiguration` and sends nothing, and neither header can be set by `extraHeaders` or a strategy.

Every request carries these headers, plus the headers of Kit strategies (cookies, CSRF, step-up proof) and of
`extraHeaders`:

| Header | Value |
| --- | --- |
| `Accept`, `Origin` | `application/json` (`*/*` on a `download` route), the configured public origin |
| `Accept-Encoding` | `identity` on a `download` route; on any other the runtime's own |
| `X-Bff-Client-IP` | `event.getClientAddress()` when it is [one IP address](#client-address) |
| `X-Bff-Secret` | the BFF secret |
| `traceparent` | the request's trace with a new span |
| `X-Tasselli-Trace-Secret` | the trace secret, when configured |
| `x-locale` | the language the person chose, when there is one; without it the backend applies its default, which must then be one of the BFF's locales (or a region of one), or every answer fails as `Bff.InvalidBackendResponse` |
| `x-timezone` | the zone resolved for the request |
| `Content-Type` | for a body, or any write to a route not marked `bodyless` |
| `Idempotency-Key` | on idempotent and confirmable routes, when given |
| `If-None-Match`, `If-Match` | on a conditional read or write, when the call gives a tag |
| `X-Tasselli-Action-Expected`, `X-Tasselli-Action-Ticket` | on a confirmable route, when the call asks for the guard or carries a ticket |
| `User-Agent` | only with `forwardUserAgent: true`: the browser's, as `forwardedUserAgent` cleans it |

<a id="client-address"></a>The client address is what the platform gives. A port, brackets or a zone some proxies and
sockets add are left out (`198.51.100.7:50123` is sent as `198.51.100.7`). When the platform gives a list, a name or
nothing, the header is not sent, and the backend counts every such client under the BFF's own address, in one rate limit:
the server logs one `[address]` warning the first time. On Node `ADDRESS_HEADER` must then name a header in which the proxy
writes one address, or `X-Forwarded-For`, where `XFF_DEPTH` says which entry to take.

Nothing is copied from the browser request, apart from its `User-Agent` on a call that asks for it.
`forwardUserAgent: true` (an `UpstreamOptions` member) sends the browser's `User-Agent` as the backend request's own,
so a session created or renewed by the call records the person's device rather than the BFF's runtime. The session
functions set it on login completions (`login` and `oidc-resume` ceremony steps, the `{ userId, proof }` exchange) and
on refresh, and on nothing else. `forwardedUserAgent(headers)` keeps the header value only: printable ASCII (control
and other characters removed), trimmed, at most 512 characters (`maxForwardedUserAgent`, the length Tasselli accepts),
and nothing when no character is left; the Kit never logs it. It is client-supplied text: Tasselli records it only
with `CaptureUserAgent`, and a page shows it as text. Every other call carries the BFF runtime's own user agent, so
the backend sees the browser's only on login and refresh, and the browser chooses it: audit and detection rules
should not key on it. Neither strategies nor `extraHeaders` may set a header the transport
owns (every name above, set or not on this request) or a hop-by-hop header (`Host`, `Content-Length`,
`Transfer-Encoding`, `Connection`, ...); `extraHeaders` may not set `Cookie`, `Authorization`, `Forwarded`,
`X-Forwarded-*`, `X-Original-For` (from 0.5.0; a Tasselli 0.34 access policy reads it as a forwarded address and answers 503
to the request) or method and path overrides (`X-HTTP-Method-Override`, `X-Original-URL`, ...) either, nor replace a
strategy header. A violation throws `TypeError` before anything is sent. Paths
must be absolute, without empty or dot segments, and without an encoded slash, backslash, NUL or percent (`%2F`,
`%5C`, `%00`, `%25`), which a decoding proxy could turn into traversal; the final URL must stay on the send port's
origin.

<a id="files"></a>
## Give the browser a file

A route marked `download: true` answers a file: a document, an export, a picture. It goes through the BFF with the session,
the refresh and the headers a file needs, and is streamed, with no limit on its size.

```ts
{ method: 'GET', path: /^\/documents\/[0-9a-f-]{36}\/content$/, download: true },
```

```ts
// src/routes/api/documents/[id]/content/+server.ts
import { fileResponse } from '@tasselli/sveltekit-bff/files';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';

export const GET: RequestHandler = async (event) => {
  try {
    const path = `/documents/${encodeURIComponent(event.params.id)}/content`;
    return await bff.layer.withContext(event, async (context) => fileResponse(await bff.session.call(event, context, path)));
  } catch (error) {
    return errorResponse(error, event);
  }
};
```

- **A success is a file**, whatever its type, JSON included. It is never decoded: `result.file` holds `body`, `contentType`,
  `contentDisposition` and `contentLength`, `data` is null and `parse` is not called. A 204 has no file, and `fileResponse`
  answers an empty 204.
- **An error stays JSON** and an `AppError`, a step-up refusal included. The status decides about a refresh, before the first
  byte of the file is read.
- **The context closes when the headers have arrived**, so a long download holds no lock. An export by `POST`, with
  `authenticatedUpstream`, holds the lock until then.
- `download` together with `redirect`, `conditional` or `confirmable` throws `TypeError` at creation: their answers have no
  file. An operation of the ceremony table answers JSON only.

`fileResponse(result, { inline })` writes the headers itself, and drops every header of the backend, also one that
`responseHeaders` allows:

| Header | Value |
| --- | --- |
| `Content-Type` | From the list below, else `application/octet-stream` |
| `Content-Disposition` | `attachment`, or `inline` when asked and allowed, with the file name of the backend |
| `Content-Length` | The one of the backend, unless the answer was compressed |
| `X-Content-Type-Options` | `nosniff` |
| `Content-Security-Policy` | `default-src 'none'; style-src 'unsafe-inline'; sandbox` |
| `Cross-Origin-Resource-Policy` | `same-origin` |
| `Cache-Control` | `private, no-store` |
| `Accept-Ranges` | `none` |

| Type of the backend | Goes out as | Shown with `inline: true` |
| --- | --- | --- |
| `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `image/avif` | The same | Yes |
| `text/plain` | `text/plain; charset=utf-8` | Yes |
| `application/pdf` | `application/pdf` | No, saved |
| Everything else, or none | `application/octet-stream` | No, saved |

- **The type is never copied.** A backend often repeats what the uploader wrote, so an SVG, an HTML page or a script is saved
  and cannot run on the application's origin. Do not build the answer from `result.file` and `result.headers` by hand.
- **An `<img>`** shows an attachment too, so a picture on a page needs no `inline`.
- **A text in another charset** than UTF-8 shows wrong characters; saved, it is intact.
- **The file name** loses control and direction characters, and `/` and `\` become `_`. A name that is not plain ASCII, or
  holds a quote or a percent sign, goes in `filename*` as UTF-8, with a plain one beside it. One of more than 200 characters is
  cut before its extension.
- **`createHandle` keeps these headers** and adds its others, as long as nobody touches them. Change one, in a handle of your
  own or with `event.setHeaders`, and the file can lose its sandbox. See
  [the headers of a file](hooks.md#the-headers-of-a-file).

**Time limits.** `timeoutMs` counts until the headers, and then again between two chunks, whichever side is slow. A person
who pauses a download for longer loses it, and a body that nobody reads ends too. When the browser leaves during the file,
the call to the backend is aborted; `abortWithRequest` is not needed. Before the headers this takes a runtime that aborts
`request.signal` ([runtimes](runtimes.md#request-signal)); without it the call may go on until the time limit.
When the backend breaks off, or sends another length than it declared, the connection to the browser breaks, so half a file
never looks complete. This needs an answer that is not compressed, so the BFF asks for one with `Accept-Encoding: identity`.
From a backend or a proxy that compresses anyway the file still arrives, without a length: if that proxy ends it early in an
orderly way, nobody can tell. On Workers each download that breaks or runs out of time is also an uncaught
`AppError: Bff.BackendUnavailable` in the log, which the runtime writes itself.

A browser that stops reading on Node can keep its own connection open after the limit, until it reads on or closes it; the
call to the backend has ended by then.

**Downloads at the same time** are not counted: each holds one connection to the backend until it ends, also a slow one, which goes
on as long as every chunk is taken within `timeoutMs`. Limit the open connections of a client at the edge or in the proxy, and
serve large files that many people take from an object storage.

A `HEAD` request gets the headers of the file, and `createHandle` ends the call to the backend. Without `createHandle`, the
adapter of Node reads the whole file from the backend, drops it and only then answers.

**Not supported.** `Range` is not forwarded, so a download starts again from the beginning, and a 206 of the backend is 502
`Bff.InvalidBackendResponse`. A video that a person seeks in, and anything a shared cache should keep, belongs in an object
storage.

<a id="uploads"></a>
## Take a file from the browser

A route with `upload` takes a file: a document, a picture, a form with both. The BFF reads the whole file into memory, then
sends it with the session, so it can send the same bytes again after a refresh. The largest file is 10 MiB; a larger one
belongs in an object storage, sent there with a signed address.

```ts
{ method: 'POST', path: /^\/documents$/, idempotent: true, timeoutMs: 60_000,
  upload: { types: ['multipart/form-data'], maxBytes: 10_485_760 } },
```

```ts
// src/routes/api/documents/+server.ts
import { withUpload } from '@tasselli/sveltekit-bff/files';
import { errorResponse } from '@tasselli/sveltekit-bff/transport';

export const POST: RequestHandler = async (event) => {
  try {
    const result = await withUpload(bff, event, '/documents', (context, file) =>
      bff.session.authenticatedUpstream(event, context, '/documents', { method: 'POST', ...file }));
    return json(result.data);
  } catch (error) {
    return errorResponse(error, event);
  }
};
```

The page sends it with `fetch`, since the CSRF token travels in a header: a plain HTML form cannot upload this way.

```ts
import { requestError } from '@tasselli/sveltekit-presentation/client';

const response = await fetch('/api/documents', {
  method: 'POST',
  headers: { 'X-App-CSRF': state.csrf, 'Idempotency-Key': key }, // one key for each file, the same when it is sent again
  body: new FormData(form),
});
if (!response.ok) throw await requestError(response);
```

- **`types`** are media types without parameters or wildcards, compared with the whole `Content-Type` of the request.
  **`maxBytes`** is 1 to 10485760. A GET, `confirmable` or `bodyless` route with `upload` throws `TypeError` at creation.
- **`withUpload(bff, event, path, action, { method })`** finds the route by `path` and the browser's method, or `method` when
  the backend call has another. It checks `admitWrite`, the session, the type, the length and the key before the first byte.
- **`file`** holds `rawBody`, `contentType` and `idempotencyKey`. The bytes and the type go on as they came, never decoded. A
  body with a `Content-Encoding` is refused. The transport checks type and size again before each send.
- **The file is there for the action only.** `file.rawBody.blob()` throws after it, and after one of the ends below.
- **A key is required on an `idempotent` route**: without a valid `Idempotency-Key` (16 to 128 characters of
  `A-Z a-z 0-9 _ -`) the answer is 400. Mark an upload route `idempotent` when the backend supports it, or a person who tries
  again after a lost answer can store the file twice.
- **A browser writes a new multipart boundary each time**, so the raw body of a repeated form differs. A backend that compares
  a repeated request with the first one has to compare the parts, not the bytes.
- An operation of the ceremony table and a [confirmable write](ceremonies.md#confirm-a-product-write) take JSON only.

**The lock.** The file is read without the [lock of the browser](session.md#parallel-calls-of-one-browser), so a slow phone does
not stop the person's other writes. The lock is held for the action, as for every write. When the session ended meanwhile, or is
another one, the answer is 409 `Bff.BindingChanged` and nothing is sent. The page then reads the state again and shows the
sign-in, or who is signed in now; the file is still chosen, and the person sends it again or not.

**A tenant or a team that the person can change** is not part of that comparison: the BFF does not know it. When your product
keeps the current one in `context.product`, another tab can change it while the file is read, and the action would file the
document under the new one. So let the page name the tenant in the address, and refuse in the action when it differs:

```ts
const result = await withUpload(bff, event, `/teams/${team}/documents`, (context, file) => {
  if (context.product?.team !== team) throw new AppError('Product.TeamChanged', 409);
  return bff.session.authenticatedUpstream(event, context, `/teams/${team}/documents`, { method: 'POST', ...file });
});
```

**On Node, raise `BODY_SIZE_LIMIT`.** adapter-node refuses a body over 512 KB unless this variable says otherwise, for the whole
application: set it to the largest `maxBytes`, for example `BODY_SIZE_LIMIT=10485760`. The Kit's JSON routes
keep their own limits.

### Memory

A file counts three times its declared length, or three times `maxBytes` without one, from before the first byte until the action
has ended. `uploadBudgetBytes` is what all uploads of a transport may count together.

- **One person gets a quarter** of it, over all their browsers, or one file of the largest `maxBytes` when that takes more. With the
  defaults and files of 10 MiB, that is two files at a time on Node and one on Workers, so a page sends several large files one
  after the other. Every call of `forwardUpload` together gets half. `createTransport` throws when the largest `maxBytes` does
  not fit in the half.
- **A full share** is 429 `Bff.RateLimited`, **a full budget** 503 `Bff.UploadsBusy`. Nothing was read or sent. `Retry-After` is
  an estimate: when the first of the files in the way ends if nothing more of it moves. It can end sooner, or later.
- **Each transport has a budget of its own**, in each process or isolate. Use the one of the BFF for everything; an application with a second one divides
  the memory between them.
- On Workers two accounts that send files of 10 MiB fill the budget of an isolate, on Node it takes four. A smaller `maxBytes`
  leaves room for more people. Limit how many uploads a client may begin at the edge.

### Time limits

| While the file | It ends |
| --- | --- |
| is read | after 30 seconds without a byte, 5 minutes in all, when it is far too slow for those, or when the browser leaves: 400 `Bff.BodyIncomplete` |
| waits for the lock | after 110 seconds: 503 `Bff.UploadsBusy`, nothing sent |
| is sent | with the `timeoutMs` of the route: 503 `Bff.BackendUnavailable`, as any call without an answer |

- **Far too slow** is below a quarter of the average speed that the 5 minutes need, after the first 30 seconds: about 70 kbit/s for
  a file of 10 MiB and 7 kbit/s for one of 1 MiB. Such a file would arrive in time only if the connection became more than
  four times faster, and it holds memory that others wait for. To arrive, 10 MiB need about 280 kbit/s. A file without a declared
  length counts as one of `maxBytes`; browsers declare it.
- On Workers the runtime fills a block of 64 KiB before the BFF sees it, so there it is 30 seconds without a full block: a
  connection slower than about 17 kbit/s loses the upload.
- The action has 10 seconds to start its first backend call, and at least as long between two. After that the file is gone, and
  the call that wants to send it is 503 `Bff.BackendUnavailable`.
- On Workers a request can end before its upload does, and nothing of it runs any more. Its part of the budget then ends by itself:
  40 seconds after the last bytes, 2 minutes after the read, or 10 seconds after the longest time limit of the action's calls.
  So give an upload route a short `timeoutMs`.

<a id="uploads-step-up"></a>
### A file that needs a step-up

**Better: two calls.** Upload the file as a draft, without a step-up, then confirm the draft with a small JSON write that has one:

```ts
// 1. withUpload(bff, event, '/documents/drafts', ...) as above, which answers the id of the draft
// 2. a small write, once the person has verified
await bff.elevation.stepUpWrite(event, context, `/documents/drafts/${id}/confirm`, {});
```

It works without an elevation window and for a route that wants a proof each time, and nobody sends a file twice. The backend
deletes the drafts that nobody confirms.

**Or one call, with `stepUp: true`.** A proof lives for a minute, which a slow upload can outlast. So the file goes with an
[elevation window](session.md#step-up-elevation) or not at all, and `stepUpWrite` takes the file in place of the input:

```ts
const result = await withUpload(bff, event, '/documents', (context, file) =>
  bff.elevation.stepUpWrite(event, context, '/documents', undefined, { ...file }), { stepUp: true });
```

`stepUpWrite` sends a POST unless `method` says otherwise. Use the two together: without `stepUp: true` nothing opens the window,
and the person would verify again and again. The BFF looks before the file travels:

| Case | What happens |
| --- | --- |
| A window is open, no held proof | The upload goes on |
| A held proof | The proof is spent on a new window, as by a JSON write: also under an open one, which may be weaker or about to end, and after a route that refused one (`freshProof`) |
| Neither, or no window and a proof for an account change or an action, which stays unspent | 409 `Bff.StepUpRequired`: the person verifies, then sends |
| The strategy is `proofHeader()` | 503 `Bff.InvalidConfiguration` at once |
| The host opens no window, as by default (`ElevationLifetime`) | The same 503, when the first proof is to be spent; it stays unspent. Under a window that is open already the upload goes on |
| The host limits the exchange | The 429 with its wait; the proof stays unspent. Under a window that is open already the upload goes on |
| The new window has already ended on the clock of the BFF | 503 `Bff.InvalidConfiguration`: set the clocks of the BFF and the host |

- **The window can end** while the file is read or waits for the lock. The answer is then 409 `Bff.StepUpRequired` with nothing
  sent, and the file has to travel again. So set `ElevationLifetime` longer than a slow upload takes.
- **The backend decides.** When it asks for a proof although the window is open, the route wants one each time: 503
  `Bff.InvalidConfiguration`, since a 409 would let the person send the file again and again. Use two calls there. When the
  window has ended by then, it is 409 `Bff.StepUpRequired`.
- **A page must not send a file again on 503 `Bff.InvalidConfiguration`:** the answer stays the same until somebody changes the
  application or the host. `requestError` reads it as `outcomeUnknown`, like any 5xx, since other places answer it after a write
  that ran, such as `fileResponse` for a route without `download`.
- **Where the person returns to:** the 409s that `withUpload` answers itself keep no return target, also when the action gives
  `stepUpWrite` a `returnView`. Only a refusal inside `stepUpWrite` does.
- **After a refusal of the upload itself**, such as a full budget, the window stays open: the next try needs no new proof.
- **Let the person verify before the file is sent.** The 409 comes while the browser still sends, and on Workers a page can see a
  network error in its place (below).

### A refusal while the browser still sends

The BFF answers a refusal at once. What the page sees depends on the runtime and the browser. On Node the adapter takes in the
rest of the body and drops it, and a browser shows the code when it has sent everything. That takes a connection that stays
open: behind a reverse proxy, let it keep its connections to Node, since with `Connection: close` Node ends one that is still
receiving, and the code is often lost. The Workers runtime closes the
connection instead: run locally, Chromium showed the code at once, WebKit not every time, and Firefox a network error. So check
the size and the type in the page before you send, and treat a network error as an unknown outcome: send the file again with
the same key.

### A signed webhook

A body that a third party signed must arrive unchanged, and it has no session. `forwardUpload` takes the transport of the BFF:

```ts
{ method: 'POST', path: /^\/webhooks\/acme$/, upload: { types: ['application/json'], maxBytes: 262_144 } },
```

```ts
await forwardUpload(bff.transport, event, '/webhooks/acme', (file) =>
  bff.transport.upstream(event, '/webhooks/acme', { method: 'POST', ...file }));
```

It checks **neither a session nor CSRF**, only the route, the type and the length: use it for a caller that has neither.
SvelteKit itself answers 403 to a form type, multipart included, that comes without the `Origin` of the application or one of
`csrf.trustedOrigins`, so this takes a sender of JSON or another type that no form has. The
signature header goes through `extraHeaders`. The key of an `idempotent` route is passed on when the caller sent one, and not
required. Anyone can call such a route, so keep `maxBytes` small and limit it at the edge.

The Kit does not scan a file or check that its content fits its type. That belongs in the backend, which keeps the file.

## Errors

Failures throw `AppError` (`code`, `status`, `source`, `retryAfterSeconds`, `retryAt`, `params`, `userId`, `fields`):

| Situation | Code and status |
| --- | --- |
| Route, method or query not registered; unsafe path | `Bff.RouteRejected`, 404 |
| Malformed idempotency key; an upload to an `idempotent` route without one | `Bff.InvalidRequest`, 400 |
| An upload that stopped, was far too slow, broke off or is not as long as it declared | `Bff.BodyIncomplete`, 400 |
| An upload over the `maxBytes` of its route | `Bff.InputTooLarge`, 413 |
| An upload of a type the route does not list, or with a `Content-Encoding` | `Bff.UnsupportedMediaType`, 415 |
| An upload whose session ended or changed while it was read | `Bff.BindingChanged`, 409 |
| An upload beyond the share of the memory that one person gets, with `Retry-After` | `Bff.RateLimited`, 429 |
| An upload when the memory for all is full, with `Retry-After`, or that waited too long for the lock; nothing was sent | `Bff.UploadsBusy`, 503 |
| `withUpload` or the bytes of a file on a route without `upload` | `Bff.InvalidConfiguration`, 503 |
| An upload with `stepUp: true` without a window or a proof that opens one, or whose window ended before the send | `Bff.StepUpRequired`, 409 |
| A file with a step-up when the strategy or the host opens no window, or when the backend wants a proof although one is open | `Bff.InvalidConfiguration`, 503 |
| Malformed entity tag | `Bff.InvalidInput`, 400 |
| Backend error answer | the envelope's `error.code` (or a product's top-level `code`), the backend status, `source: 'backend'`; a `Bff.*` code is never taken from the backend |
| Backend error answer without a usable code | `Backend.RateLimited` for 429, `Backend.RequestFailed` otherwise |
| Malformed JSON; `x-resolved-locale` without `x-resolved-timezone` or the reverse, a malformed resolved zone, a resolved locale that is neither an allowed locale nor a region of one; a success body the call's `parse` refuses; a redirect on a route not marked `redirect`, or a 304 that is not the answer to this call's validator; a 205 or 206 on a `download` route | `Bff.InvalidBackendResponse`, 502 |
| Network failure, or a timeout before the answer or its body completes | `Bff.BackendUnavailable`, 503 |
| A browser body over the runtime's own limit (adapter-node's `BODY_SIZE_LIMIT`, 512K by default), answered by `errorResponse` with no log line | `Bff.InputTooLarge`, 413 |

A backend error adopts the backend trace id (`X-Tasselli-TraceId`, else the body `traceId`), so the visible id
matches the backend logs. `Retry-After` (delta seconds) on a 429 or 503, on a 401 whose code is
`Authentication.AttemptsExceeded` (an authentication lockout), or on a 409 whose code is `Idempotency.InProgress` (the first
request with the same key still runs: send it again after the wait), becomes `retryAfterSeconds`, capped at 300 for the wait
the browser shows, and `retryAt`, the exact deadline in milliseconds since the epoch (dropped beyond a day), so a long
lockout keeps its real end. Show a person the time of `retryAt` when there is one: after the 300 seconds of a longer wait the
backend still refuses. Use `retryAfterSeconds` for a value without a clock, such as the delay before the next poll. Any other 401 or 409 drops it, and so does an HTTP date or a value that is not a positive whole
number of seconds; the status stays the backend's. Optional `params` (at most 8 short strings or finite numbers) are kept for
the message; no other member of an error body passes, apart from the two a route declares (below). One is read for the message: a Tasselli 0.35 403
`Authentication.MfaSetupRequired` with `factorElsewhere: true`, on the envelope's `error` or in the flat body of the
session login, says the one factor is a device key of another client, a native app, and becomes `params.reason:
'factorElsewhere'`. Two more come from Tasselli 0.36's envelope `error` (RFC 0010): a 401
`Authentication.AccountChangeProofRequired` keeps `params.level` (`primary`, `multiFactor` or `phishingResistant`) and
`params.methods`, its `totp` and `passkey` joined by commas (empty when it names neither), and a 409
`Authentication.RecentFactorCooldown` keeps `params.availableAt`, an ISO 8601 instant. A member of another shape is left
out.

The resolved presentation is a pair: an answer carries neither `x-resolved-locale` nor `x-resolved-timezone` (an early
refusal, a 429) or both, each valid. `parse(data)` in the call options is the product's typed projection of a success
body: the caller gets what it returns as `data`, and a throw answers 502 with no detail, so no unchecked member
passes. `session.call(..., { parse })` takes it too.

A bulk operation that stops at one person (for example a role assignment for several people) can name that person:
on a route marked `errorUserId: true` (a ceremony entry takes `errorUserId: true` for its route), a top-level `userId`
of the error body that is a canonical lowercase "D" Guid becomes `AppError.userId`. Any other spelling, any other
type and any other route drop it, and it passes no other member of the body (a name, an email address). The presentation
client exposes it as `AppRequestError.userId`, so the screen names the person from its own data. Of two ceremony entries on one
backend route, only the one that declares it answers with `userId`.

<a id="validation-fields"></a>A form can mark the field a backend refused: on a route marked `errorFields: true` (a
ceremony entry takes `errorFields: true` for its `write` or `read`), the fields of a validation error reach the browser.
The BFF reads them from the envelope's `error`: `field` and `max` of the error itself, with its `code`, or those of each
entry of `error.errors[]`. A backend names a field with Tasselli's `FieldValidationError`, and from 0.40 a host names the
fields of its validators with `NameFields` of `AddTasselliValidation`; an error that names none has no `fields`.

```ts
{ method: 'POST', path: /^\/customers$/, errorFields: true },
```

```ts
fields?: readonly { field: string; code: string; max?: number }[]
```

The list holds the first 20 entries that fit. A field is up to 100 characters: names of letters, digits and `_`, joined
by dots, with indexes, such as `lines[0].postalCode`. A code is up to 64 characters among letters, digits, `.` and `_`,
and is never a `Bff.` code. `max` is a whole number, 0 or more. An entry that does not fit is left out. The backend's
`description` never reaches the browser, since it can repeat what a person typed: the page has its own text for each
code. `AppError`, the body of `errorResponse` and the presentation client's `AppRequestError` carry `fields`. The names
come from the backend: compare them with the names of the form (`fields.find(...)` or a `Map`), and never put one into
markup or a selector. A ceremony entry with a uniform `refusal` cannot set the flag, which would tell its reasons apart.

`errorResponse(error, event)` answers the browser with `{ code, source, status, traceId }`, plus
`retryAfterSeconds` (and `Retry-After`), `retryAt`, `params`, `userId` and `fields` when set. Any other error answers 500 `Bff.Unexpected` with no
detail, and logs one line with the trace id the browser got, the class of the error and the file, line and column that threw
it: `[trace 4bf9...] Unexpected error: TypeError at chunks/orders.js:12:7`. The message is not logged, since it can hold
what a person typed; a route that needs it catches the error itself.

## Identity providers: `/providers`

```ts
// src/lib/providers.ts
import { google, microsoft, defineProvider, providerRegistry } from '@tasselli/sveltekit-bff/providers';

export const providers = providerRegistry([google(), microsoft(), defineProvider({ id: 'acme', authorizeHosts: ['sso.acme.example'] })]);
```

Built in: `google()` (accounts.google.com), `microsoft()` (login.microsoftonline.com), `apple()` (appleid.apple.com).
The registry feeds:

- `providers.ids` into `knownProviders` of the configuration, so an unregistered id in `PROVIDERS` is an error;
- `providers.origins` into SvelteKit's `csrf.trustedOrigins` and the CSP `form-action` directive, for OIDC
  `form_post` callbacks (in `vite.config.ts`);
- `providers.redirect(id, url)`, which checks an authorization URL before the browser is sent there: HTTPS, one of
  the provider's hosts, no credentials, no port.

A synthetic identity provider on the loopback address (local development, end-to-end tests) is declared with
`localProvider({ id, origin: 'http://127.0.0.1:5556', allowLoopback: true })`. It accepts only that exact origin
(`localhost`, `127.0.0.1` or `[::1]`, HTTP or HTTPS, any port) and feeds that origin to `origins`; `allowLoopback:
true` is required. `providerRegistry` also refuses (`TypeError`) any provider object whose `localOrigin` is not such
a loopback origin, so a hand-built or spread provider cannot open plain HTTP or a public host. `defineProvider` and the built-in providers keep refusing loopback hosts, other schemes and
non-default ports, so leave `localProvider` out of production configuration.

## Request input: `/input`

- `fromRequestInput(event, read, { notFound, fallback })`: runs code that interprets the path, query or form of a
  page request. A failure is logged with the trace id and the path only, and answered with `fallback()` or 404 with
  `notFound()` (a catalog message). SvelteKit `error()` and `redirect()` pass through.
- `requestState(read)`: wraps a read so every load of the same HTTP request shares one call.
- `quietEvent(event)`: a load event copy whose `url` registers no dependency.
