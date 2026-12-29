# Search and remember what people use

Tasselli 0.37 keeps search (`MapTasselliSearch`) and usage memory (`MapTasselliUsage`; `fabricators.tasselli.search` and
`usage` `>=0.37.0 <0.41.0`, see [versions of Tasselli](runtimes.md#versions-of-tasselli)): one query is answered by the
product's providers, each checked against the person's permissions, and the items a person uses are remembered so the
command palette can list the frequent and recent ones. The browser reaches both only through the BFF: `createSearch` from
`@tasselli/sveltekit-bff/search` gives one route handler per route, each of which opens the browser's context, checks its
input before any backend call, calls the backend with the sealed session and answers a body rebuilt from checked fields.
`createSearchClient` and `createUsageRecorder` from `@tasselli/sveltekit-presentation/search-client` are the browser's side;
[the command palette and the shortcuts](search-ui.md) draw it. What the host decides (the scope, the providers, the
permissions, the ranking, the options) is described in the backend's search guide.

A product that does not use them changes nothing: the modules are imported only where they are used, and the BFF accepts
no search route until `searchRoutes()` and `usageRoutes()` are in its routes.

## Set it up

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { createSearch, searchRoutes, usageRoutes } from '@tasselli/sveltekit-bff/search';

export const bff = createBff({ config, store, product, routes: [...productRoutes, ...searchRoutes(), ...usageRoutes()] });
export const search = createSearch(bff);
```

```ts
// src/routes/api/search/+server.ts
export const POST = search.search;
// src/routes/api/usage/events/+server.ts
export const POST = search.events;
// src/routes/api/usage/frequent/+server.ts
export const GET = search.frequent;
// src/routes/api/usage/recent/+server.ts
export const GET = search.recent;
// src/routes/api/usage/forget/+server.ts
export const POST = search.forget;
// src/routes/api/usage/settings/+server.ts
export const GET = search.settings;
export const POST = search.settings;
```

`createSearch` throws `TypeError` for an invalid option and for a BFF whose routes lack `searchRoutes(upstream)` (and
`usageRoutes(usageUpstream)` unless `usage: false`, for a product that registers no usage memory: its usage handlers then
answer 404 `Bff.RouteRejected`).

| Option | Default | Purpose |
| --- | --- | --- |
| `upstream` | `/search` | The prefix the backend passed to `MapTasselliSearch`; give the same to `searchRoutes`. |
| `usageUpstream` | `/usage` | The prefix of `MapTasselliUsage`; the same to `usageRoutes`. |
| `usage` | `true` | `false` when the product has no usage memory. |
| `minimumQueryLength`, `maximumQueryLength` | 2, 200 | The host's `SearchOptions` values (1 to 10 and 16 to 500). A query outside them answers 400 before the backend. Keep them equal to the host's, also after a reload of its options. |
| `maximumResults` | 50 | The host's `MaximumResults` (1 to 200), the largest `limit` a search may ask for. |
| `maximumReadLimit` | 20 | The host's `MaximumReadLimit` (1 to 50) for the usage lists. |

## Routes

| Handler | Method | Browser sends | Answer |
| --- | --- | --- | --- |
| `search` | POST | `{ query, limit? }` | 200 `{ results, incomplete, truncated }` |
| `events` | POST | `{ events: [{ kind, id }] }`, 1 to 32 events | 204 |
| `frequent`, `recent` | GET | optional `?kind=&limit=` | 200 `{ items, optedOut, incomplete }` |
| `forget` | POST | `{ items: [{ kind, id }] }` or `{ all: true }` | 204 |
| `settings` | GET, POST | `{ enabled }` for POST | 200 `{ enabled }`, 204 |

The query travels in the body, never in a URL. The BFF trims it, collapses runs of whitespace, refuses a control
character or a lone surrogate and checks the length; the body is capped at `6 * maximumQueryLength + 256` bytes (8 KiB for
a batch or a forget, 256 bytes for the settings). A kind is `page`, `action` or `record`; an id is 1 to 200 of
`[A-Za-z0-9._:-]`. A page or an action is a stable product key such as `orders.list`, never a URL; a search result is
recorded as a record with the id `{type}:{id}`. Use surrogate ids, never a tax code or a document number: ids are stored
for each person.

A result is `{ type, id, title, subtitle, link, score, group }`. The BFF rebuilds each from the members it checks (the
type, id and group grammar of the host, a title and subtitle of at most 200 characters without control characters or the
bidi format characters the host refuses (the marks U+061C, U+200E and U+200F, U+202A to U+202E, U+2066 to U+2069; a
zero-width joiner or non-joiner and a soft hyphen are kept), a score from 0 to 10) and drops a result that fails, in
particular one whose `link` is not a relative path (not starting with `/`, or starting with `//` or `/\`, or holding a
control character). `incomplete` lists the provider ids that timed out or failed; show it as "some results could not be
loaded". `Search.*`, `Usage.*` and `Impersonation.ActorRefused` (the settings of a session of staff acting as the
person) pass through with their status. Every answer is `Cache-Control: private, no-store`, and the BFF never logs a
body.

## Cancellation

`searchRoutes` sets `abortWithRequest` on the search route ([transport](transport.md#route-options)): when the browser aborts
a stale search, the BFF aborts the upstream fetch, the host sees `RequestAborted` and cancels its providers. The
transport's own timeout still ends a call, and the observation of a browser abort is `aborted`, never `timeout`. The route's
`timeoutMs` is 3000 by default, a little above the host's default `Deadline` of 2 seconds, so the browser sees the host's
`incomplete` answer and not a timeout; raise it with the host's `Deadline` (`searchRoutes('/search', { timeoutMs })`). The
events route has a `timeoutMs` of 5 seconds, which `usageRoutes` sets and `createSearch` checks: the host's rule for a
retried batch depends on it.

This needs a runtime that aborts `request.signal` when the client disconnects. A runtime that does not still caps the work at
the host's `Deadline`; see [runtimes](runtimes.md#request-signal).

## Rate limit and logs

The host's rate limit must be partitioned per session or per subject: one keystroke is one query to every provider. The
search client's debounce keeps a normal typist under the guide's 3 to 5 searches a second. Exclude the search prefix from
any request body logging of the host or a proxy: the body is the query.

## The browser

`createSearchClient(client, options)` takes the client of `createClient()`.

```ts
import { createClient } from '@tasselli/sveltekit-presentation/client';
import { createSearchClient, createUsageRecorder } from '@tasselli/sveltekit-presentation/search-client';

const client = createClient({ state: data.auth }); // the state the page was rendered with
const search = createSearchClient(client);
const answer = await search.search('inv 142'); // undefined when superseded, skipped or unavailable
const recorder = createUsageRecorder(client);
recorder.record('page', 'orders.list');
```

`search(text, { limit, signal })` waits 120 ms (`debounceMs`) after the last call, aborts the request in flight when a newer
text comes, skips a text below `minimumLength` (2) or above `maximumLength` (200) and answers the results, with links that
are not relative paths dropped again. A superseded call resolves `undefined`; any failure rejects with the client's
`AppRequestError` (429 and 503 are the person's to retry by typing again). A 404 means this host has no search: the client
stops asking and `unavailable.search` is true. A search is an ephemeral operation (`{ ephemeral: true }` of
`client.operation`): it keeps no request id in the client. `frequent`, `recent`, `forget`, `forgetAll`, `usageEnabled` and
`setUsageEnabled` call the usage routes the same way, with `unavailable.usage` after a 404.

`createUsageRecorder(client, { maxBatch, flushInterval })` is the Kit's first batching mechanism:

- events wait in memory, once per kind and id, at most 64 (the oldest are dropped);
- a batch goes out when the queue holds `maxBatch` events (16, at most 32), `flushInterval` (10 s) after the first event
  waited, and when the page becomes hidden;
- a failed batch is retried once after 2 to 10 seconds, with jitter, and then dropped; a 400 is dropped at once; a 401, 403
  or 404 stops the recorder;
- a refusal of the host's access policy (403 `Authentication.AccessDenied`, 503 `Authentication.AccessPolicyUnavailable`, see
  [a refused place](session.md#a-refused-place)) drops that batch and any that waits for its retry, and pauses the recorder
  instead: twice `flushInterval`, then four times, up to 5 minutes, with jitter. Nothing goes out during a pause except the
  last batch of a page that closes, and later events wait in the queue;
- on `pagehide` the rest goes out with `client.keepalive('/usage/events', ...)`, at most 32 events and 8 KiB, and is never
  retried: usage memory is a convenience, and losing a few uses is accepted;
- the person's setting is read once, at the first `record`; a person who opted out, or a session of staff acting as the
  person (409), records nothing. `setEnabled(false)` drops the queue when the product's own switch turns it off;
- the events belong to the person `client.owner()` named when they were recorded. When another person signs in in the
  same tab, or the person signs out, everything held is dropped before any batch, retry or `keepalive`, and the setting
  is read again for whoever is signed in. A batch the client answers with `Bff.StaleResponse` (the person changed during
  the call) is dropped with everything held and never retried. A client whose page
  [another person signed in under](presentation.md#when-another-person-signs-in-under-the-page) sends no batch at all until the
  page is loaded again. Events recorded before any state named a person go to
  the first person named; events recorded after a sign-out never go out under the next person.

The retry bounds belong to the host's idempotency rule: a retry counts only when it reaches the store within the host's
`CoalesceWindow` of the first attempt, which the events route's 5 seconds, the single retry within 10 seconds and the
host's `WriteTimeout` guarantee. Do not retry a batch yourself.

## Test

The handlers take the same `requestEvent` and `fakeSend` of `/testing` as the others. The one new thing there is
`requestEvent({ signal })`, which models a browser that abandons the request. The [contract test](testing.md#the-kits-contract-test)
runs search and usage against a Tasselli 0.37 host.
