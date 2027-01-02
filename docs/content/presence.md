# Show who else has a record open

Tasselli 0.35 keeps document presence (`MapTasselliPresence`, `MapTasselliPresenceHub`; `fabricators.tasselli.presence`
`>=0.35.0 <0.42.0`, see [versions of Tasselli](runtimes.md#versions-of-tasselli)): a page beats every few seconds for a
resource the product names, and a snapshot lists the people who have it open and whether they have unsaved changes. The
browser reaches it only through the BFF: `createPresence` from `@tasselli/sveltekit-bff/presence` gives one route handler
per presence route, each of which opens the browser's context, checks the resource, the client id and the state, calls
the backend with the sealed session and answers a body rebuilt from checked fields. `trackPresence` from
`@tasselli/sveltekit-presentation/presence-client` is the browser's side: it beats, reads and leaves, and tells the page
who is there. The Kit renders nothing; the product decides how a header shows the viewers.

A product that does not use presence changes nothing: the modules are imported only where they are used, and the BFF
accepts no presence route until `presenceRoutes()` is in its routes. What the host decides (the scope, who may see a
resource, the groups, the intervals) is described in the backend's presence guide.

## Set it up

The transport accepts only the upstream routes `createBff` was given. Add the presence routes there, then create the
handlers. There is no scope callback: the tenant, company and app of a resource come from the host's
`IPresenceScopeSource`, and the browser names only a type and an id.

```ts
// src/lib/server/bff.ts
import { createBff } from '@tasselli/sveltekit-bff';
import { createPresence, presenceRoutes } from '@tasselli/sveltekit-bff/presence';

export const bff = createBff({ config, store, product, routes: [...productRoutes, ...presenceRoutes()] });

export const presence = createPresence(bff, {
  // The server-sent event stream; off by default.
  stream: { enabled: true },
});
```

```ts
// src/routes/api/presence/[type]/[id]/+server.ts
export const GET = presence.read;
// src/routes/api/presence/[type]/[id]/beat/+server.ts
export const POST = presence.beat;
// src/routes/api/presence/[type]/[id]/leave/+server.ts
export const POST = presence.leave;
// src/routes/api/presence/[type]/[id]/stream/+server.ts
export const GET = presence.stream;
```

`createPresence` throws `TypeError` for an `upstream` that is not a safe backend path, an invalid stream option, and a
BFF whose routes do not include `presenceRoutes(upstream)`. `upstream` (default `/presence`) is the prefix the backend
passed to `MapTasselliPresence`; give the same value to `presenceRoutes`.

## Routes

| Handler | Method | Browser sends | Answer |
| --- | --- | --- | --- |
| `beat` | POST | route parameters `type` and `id`, body `{ clientId, state }` | 200 `{ viewers, truncated, beatIntervalSeconds }` |
| `leave` | POST | route parameters `type` and `id`, body `{ clientId }` | 204 |
| `read` | GET | route parameters `type` and `id`, optional `?clientId=` | 200 `{ viewers, truncated, beatIntervalSeconds }` |
| `stream` | GET | route parameters `type` and `id` | `text/event-stream`, see [the stream](#the-stream) |

A viewer is `{ subject: { authority, userId }, state, self }`: one per person, `state` is `editing` when any open page of
the person has unsaved changes, and `self` is true for another tab or device of the caller's own subject. The list never
holds the caller's own `clientId`. `truncated` is true when the host cut the list, and `beatIntervalSeconds` is the host's
beat interval. Every answer carries `Cache-Control: private, no-store`, and each handler answers 404 `Bff.RouteRejected`
for another method (a read also takes a HEAD).

## What the BFF checks

Before any backend call:

- writes (POST) need the `Origin` of the public origin, no cross-site `Sec-Fetch-Site` and the context's CSRF token in
  the client CSRF header (`X-App-CSRF` by default), as every BFF write: 403 `Bff.CsrfRejected` otherwise, before
  anything else is checked;
- a browser without a backend session gets 401 `Bff.SignInRequired`;
- `type` is 1 to 64 of `a-z`, `0-9`, `.` and `-`, starting with a letter or a digit; `id` is 1 to 128 of `A-Z`, `a-z`,
  `0-9`, `.`, `_`, `:` and `-`, and never `.` or `..` (a URL would read them as dot segments); `clientId` is 16 to 64 of
  `A-Z`, `a-z`, `0-9`, `_` and `-`; `state` is `viewing` or `editing`. Anything else answers 400 `Bff.InvalidInput`;
- bodies are JSON (415 `Bff.JsonRequired`), at most 1 KiB (413 `Bff.InputTooLarge`), and hold exactly the members of the
  route (400 `Bff.InvalidInput`); the backend receives a body rebuilt from them;
- a read takes no query but one `clientId`; a repeated or another parameter answers 400 `Bff.InvalidInput`.

The backend checks again and decides who may see the resource. Its answers pass to the browser with their code and
`source: "backend"`: `Presence.NotFound` (404: an unknown or forbidden resource, which look the same), `Presence.InvalidInput`
(400), `Presence.TooManyResources` (409: the session holds its limit of open resources), `Presence.Unavailable` (503, with
nothing written) and the host's rate limit (429).

Answers are checked field by field: a viewer's `userId` that is not a lowercase Guid, an `authority` of 0 or more than 128
characters or with a control character, a `state` outside `viewing` and `editing`, more than 200 viewers, or a
`beatIntervalSeconds` that is not a whole number from 1 to 600 answer 502 `Bff.InvalidBackendResponse` with no detail.
Members the backend adds are dropped.

## The stream

`presence.stream` is the server-sent event fallback of the presence hub, for a page that cannot use the realtime relay
or chooses not to. It is the notification stream's own code (see [the notification stream](notifications.md#the-stream)
for the options `hub`, `connect` and `limits`, the caps, the lifetime, the renewal and the logs) with these differences:

| Difference | Presence |
| --- | --- |
| Hub | `hub` defaults to `/hubs/presence`, the path of `MapTasselliPresenceHub` |
| Watch | `Watch(type, id)` from the route parameters; there is no scope callback |
| Event | `event: presence` with `data: {}` for each change of a group the person may see; the notice carries nothing else, and a reader that falls behind gets one event for all it missed |
| Refusal | `Watch` failing with `Presence.Denied` answers `event: denied`; `Presence.Unavailable`, which includes a second `Watch` within 2 seconds, answers `retry` only |
| Dropped watch | The hub's periodic check pushes `denied` when the person may no longer see the resource: the stream ends with `event: denied` |
| Malformed resource | A type or id outside the grammar answers `event: denied` without a hub connection |
| Log | `Presence stream opened` and `Presence stream closed cause=<cause> durationMs=<ms>` |

On Node the stream needs `connect: nodeHubConnector()` from `@tasselli/sveltekit-bff/node-server`, as the notification
stream does. Each open stream is one hub connection and one more event stream for the browser, and `createPresence` has
the caps and the eviction of `createNotifications` on the same BFF: 6 open streams per browser context, 30 per client
address and 5000 per process or isolate count a browser's notification and presence streams together, and at the
per-context cap a new stream that watches takes the place of the browser's oldest of either kind. `limits` is shared, so
set it on one of the two, or to the same values on both (a `TypeError` otherwise). A page that edits one record opens one stream; count it against the browser's limit of
connections per origin when the site is served over HTTP/1.1.

A product on the realtime relay calls `Watch(type, id)` itself on a `presence` hub (see [realtime](realtime.md)) and reads
the snapshot at each `changed` it receives.

## The browser helper

```ts
import { createClient } from '@tasselli/sveltekit-presentation/client';
import { trackPresence } from '@tasselli/sveltekit-presentation/presence-client';

const client = createClient({ state: data.auth }); // the state the page was rendered with
const stop = trackPresence(client, {
  type: 'order',
  id: order.id,
  editing: () => form.dirty,
  onChange: ({ viewers, truncated }) => (people = viewers),
  stream: true,
});
// On unmount:
stop();
```

| Option | Default | Meaning |
| --- | --- | --- |
| `type`, `id` | required | The resource, in the grammar above; anything else throws `TypeError` |
| `editing` | never | Whether the page has unsaved changes. It is read every second and before each beat; a different answer sends a beat |
| `onChange` | required | The viewers changed: the first answer, and each later one whose viewers or `truncated` differ |
| `onError` | none | `(error, stopped)`: a beat or a read failed; `stopped` says the helper ended itself |
| `apiBase` | `/api` | The routes are `<apiBase>/presence/<type>/<id>`. It steers the reads and the stream only: beats and the leave go through the client, so it must equal the client's own `apiBase` |
| `stream` | `false` | Opens `<apiBase>/presence/<type>/<id>/stream` and reads after each event |
| `minimumWriteMs` | 5000 | The least time between two beats the page sends on its own account, counted from the last answer, plus one second. 1000 to 60000; it must be at least the host's `MinimumWriteInterval`, which drops a write inside its window and still answers 200 |
| `beatIntervalMs` | 20000 | The interval until the first answer names the host's. 1000 to 600000; a value outside either range throws `TypeError` |
| `clientId` | `crypto.randomUUID()` | In memory only |
| `document`, `window`, `eventSource` | the browser's | Replacements, for tests |

The helper:

- mints a client id for each call with `crypto.randomUUID()` and keeps it in memory, never in `sessionStorage`: a
  duplicated tab copies that and would share one entry;
- beats at once, then every `beatIntervalSeconds` the host answered, while the page is visible;
- beats when `editing()` changes and when the page becomes visible again, `minimumWriteMs` and a second after the last
  answered beat. The host writes an entry once per `MinimumWriteInterval` and drops a write inside that window while
  still answering 200, so a change sent early would look sent and never land;
- while the page is hidden beats only when `editing()` is true. A hidden page that is only viewing drops out of the list
  after the host's entry lifetime (60 seconds by default) and joins again with its first visible beat. A change of state
  is still sent from a hidden page, so a saved page stops showing unsaved changes. Browsers slow the timers of a hidden
  tab, and the host keeps an `Editing` entry alive for 3 minutes for that reason;
- leaves with `client.keepalive` on `pagehide` and when stopped. `keepalive` is a method of the client from `/client`: it
  sends a POST with the CSRF token the client already holds and `fetch`'s `keepalive` flag at once, without reading state
  or awaiting a digest, which cannot run while a page unloads. It is for idempotent writes that may be lost, such as this
  leave, and refuses a path that is not a plain path under `apiBase`. A page that returns from the back-forward cache
  joins again;
- with `stream: true` reads the snapshot after each stream event, at most once a second, and reads nothing while hidden;
  a read that a newer beat answer overtook is dropped, and a failed read reaches `onError` without slowing the beats. The
  stream is closed on `pagehide` and opened again on a return from the back-forward cache; a `denied` event closes it for
  good and the beats go on;
- stops by itself on 400, 401, 403 and 404 (the record is gone, the person signed out, or the host does not offer
  presence), without a leave, and calls `onError(error, true)`. A 403 `Authentication.AccessDenied`, the host's access
  policy refusing [the person's place](session.md#a-refused-place), does not stop it. That and any other failure, 409
  `Presence.TooManyResources`, 429, 503 and a network failure included, calls `onError(error, false)` and tries again after
  a growing wait with jitter (twice the interval, then four times, up to 5 minutes), longer when the answer says
  `Retry-After`. After the access policy's refusal it reads nothing after a stream event until a beat passes;
- renders nothing and returns the function that stops it.

A host before 0.35.0 answers 404, so the helper stops after its first beat.

## Limits and things the page can infer

The snapshot lists people, never pages: two tabs of one person are one viewer, and another tab of the caller is `self`. A
resource's viewers are visible only to the people the host's authorizer lets see them, so a product with several
audiences (agents and customers, say) gets different lists for each. The Kit passes what the host answers and adds no
rule of its own.
