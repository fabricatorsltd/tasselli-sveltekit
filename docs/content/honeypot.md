# Report honeypot hits to the backend

A Tasselli host records requests to paths no honest client visits, such as `/.env` or `/wp-login.php`, with
`UseTasselliHoneypots` (Tasselli 0.29 and later; see the Tasselli guide to
[intrusion detection](https://docs.fabricators.dev/tasselli/0.29.1/guides/intrusion-detection/)). When the backend sits
behind a private Workers service or VPC binding, scanners reach only the public BFF and the host never sees those
paths. `createHoneypotHandle` from `@tasselli/sveltekit-bff/honeypot` closes that gap: it recognizes a hit on a decoy
path and repeats it to the host, with the client address the platform resolved, so the host's honeypot counts it as it
counts a direct hit.

```ts
// src/hooks.server.ts
import { sequence } from '@sveltejs/kit/hooks';
import { waitUntil } from 'cloudflare:workers';
import { createHandle } from '@tasselli/sveltekit-bff/hooks';
import { createHoneypotHandle } from '@tasselli/sveltekit-bff/honeypot';
import { config, send } from './lib/server/bff';

export const handle = sequence(createHandle({ config }), createHoneypotHandle({ config, send, waitUntil }), productHandle);
```

On Workers pass `waitUntil`: without it the runtime may cancel the forward once the answer is sent. On Node, leave it
out: the server keeps running after the answer.

## What the host needs

The forward is an ordinary request of the transport, so the host needs the same trust settings as for every other BFF
call, plus the honeypot middleware after the address middleware:

```csharp
app.UseBffClientIp(builder.Configuration); // Network:TrustBffClientIpHeader, Network:BffClientIpSecret
app.UseTasselliHoneypots(options =>
{
    options.TrustedClientAddress = true;
    options.Paths = ["/.env", "/wp-admin*"]; // the same list as the BFF's paths
});
```

- Give both sides the same path list. The host records only an entry it watches; with neither side configured, both
  use the same default list (`defaultHoneypotPaths`).
- `TrustedClientAddress = true` is right only while `UseBffClientIp` authenticates the BFF. If the secrets differ, the
  host keeps the address of the binding peer, every forwarded hit counts under that one source, and a source that
  crosses the host's threshold spends the network login budget of that address. Keep the BFF secret and the trust
  setting in step.
- Map no endpoint on a decoy path: the host refuses to start with one, and one mapped after `UseTasselliHoneypots`
  fails every request until a restart. Keep the product's own SvelteKit routes off the list too: the BFF does not
  check them, and a prefix entry such as `/wp-admin*` also matches `/wp-adminfoo`.

## What the handle does

For a request whose path matches an entry (an exact path, ignoring a trailing slash, or a prefix ending in `*`, both
compared case-insensitively after percent-decoding, so `%2F` counts as `/` here though not on the host):

1. It sends `GET` of the entry itself to the host through the transport: the configured exact path, or the prefix
   without its `*`. The requested path, its query, the method and the body never travel. The headers are the
   transport's own: the BFF secret, the client address from `event.getClientAddress()`, `Origin`, `Accept` and the
   trace headers. No cookie, `User-Agent`, `x-locale`, `x-timezone` or forwarding header is sent.
2. It answers without waiting for the forward: `answer(event, entry)` when given, else the app's own answer
   (`resolve(event)`), as for any unknown path. The answer is the same whether the forward is sent, refused by a limit,
   or fails.
3. Any outcome of the forward ends it: the host's not-found answer, a refusal, a timeout or a failed binding. It is
   never retried and never logged with the visitor's data.

Sub-requests (`event.fetch` from a load) are never matched. Compose the handle after `createHandle`, which checks the
host and the configuration and starts the trace that the forward continues. A request `createHandle` answers itself
never reaches the honeypot: a wrong host (421), an invalid configuration (503), or a locale redirect of the Paraglide
middleware. With a Paraglide URL strategy that redirects unprefixed paths, exclude the decoy paths from it, or list
the prefixed forms too.

## Client address

The address comes from the platform, never from a request header the client controls. On Cloudflare Workers,
`getClientAddress()` is `CF-Connecting-IP`, which the edge sets. On Node it is the socket peer unless the adapter is
told to trust a proxy header (`ADDRESS_HEADER` and `XFF_DEPTH` of `@sveltejs/adapter-node`); set those only for a proxy
you run. `startNodeServer` logs one warning the first time a request arrives from a peer that is not the machine itself, or
from a proxy on the machine, while
`ADDRESS_HEADER` is unset (from 0.5.0): behind a reverse proxy every client then has the proxy's address, and the backend's
Tasselli 0.34 access policy, rate limits and honeypot count that one. The Kit cannot tell a proxy from a direct
connection, so it only warns. The address must be one plain IPv4 or IPv6 literal, as `UseBffClientIp` requires: a missing address, a list,
a zone id (`fe80::1%eth0`) or a name skips the forward instead of letting the host count the hit under the binding
peer. `onSkip('address')` reports each such skip; `onSkip('limit')` reports a hit a limit refused.

## Limits

A scanner can send thousands of hits; the handle never multiplies them toward the host.

| Option | Default | Meaning |
| --- | --- | --- |
| `paths` | `defaultHoneypotPaths` | Exact paths, or prefixes ending in `*`, of plain segments |
| `perSource` | `{ limit: 3, windowMs: 600000 }` | Forwards per source (an IPv4 address, or an IPv6 /64 as the host partitions it) in a window; 3 in 10 minutes matches the host's default `Threshold` and `Window` |
| `maxPerMinute` | 60 | Forwards per minute across all sources |
| `maxInFlight` | 4 | Forwards at once; a hit beyond them is not forwarded |
| `maxTrackedSources` | 10000 | Sources remembered for `perSource`, least recently used evicted |
| `timeoutMs` | 5000 | Milliseconds before a forward is abandoned |
| `answer` | the app's own answer | The response for a decoy request |
| `onSkip` | none | `(reason: 'address' \| 'limit') => void`, called for each hit not forwarded |
| `waitUntil` | none | Keeps the forward alive after the answer (Workers) |
| `send`, `headers` | the transport's | The send port and the transport header names |

A hit beyond a limit is answered as usual and dropped, never queued. The counters live in memory per server process
or Workers isolate, so a fleet forwards up to its size times the limits, and the host sees at most `limit` hits per
source in a window: its `honeypot.hits` count is a lower bound. Invalid paths or limits throw `TypeError` at creation.

## Privacy

The host receives the client address, which it needs to partition sources, and the configured entry; it stores the
address only as the network partition inside its sealed signals (see the Tasselli guide's privacy section). The BFF
keeps the per-source counters in memory only, keyed by that partition, for the window.
