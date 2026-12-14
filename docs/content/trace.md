# Propagate traces and show the trace id

Every request gets a W3C trace, like a Cloudflare Ray ID. The BFF forwards it to the backend with a new span per
call and shows the trace id as the reference of any error, so a person can quote it and an operator can find the
request in the backend logs. `@tasselli/sveltekit-bff/trace` uses Web Crypto only and is Workers-safe.

## Start a trace per request

```ts
import { traceFromRequest } from '@tasselli/sveltekit-bff/trace';

event.locals.trace = await traceFromRequest(event.request.headers);
```

A `traceparent` sent by the browser is never trusted by default: a caller could join its own traces or force
sampling. Opt in only behind a proxy you control:

| `trust` | Continues the trace from |
| --- | --- |
| absent (default) | nothing: every request starts a new trace |
| `'traceparent'` | the incoming `traceparent`, when valid; use it only behind a proxy that overwrites the header |
| `'cf-ray'` | the Cloudflare `cf-ray` header, hashed into a stable 32-hex trace id |

## Call the backend

`childTraceparent(trace)` returns a `traceparent` with the same trace and a new span for one backend call. Tasselli
continues a BFF trace only when it trusts the caller: configure the backend with
`IncomingTraceContext = TraceContextTrust.Trusted` and the trace secret, and send the secret in
`X-Tasselli-Trace-Secret` (the `TRACE_SECRET` setting). Otherwise Tasselli starts its own trace and the ids
differ. The Kit transport sends `traceparent` with a new span on every call, and the secret when `TRACE_SECRET` is
set; the notification stream and the realtime relay send `traceparent` too. A product's own backend client, outside
the transport, sends both itself.

## Show the right id

Tasselli answers with its trace id in `X-Tasselli-TraceId` and in the `traceId` member of error bodies. Once an
answer carried a valid id, set `trace.backendTraceId` (the Kit transport does so for a backend error answer); `visibleTraceId(trace)` then returns the backend id, otherwise
the BFF id. Return it on every response (for example `X-Trace-Id`) and in JSON errors.

`isTraceId(value)` validates a 32-hex, non-zero id before you adopt one from a response.

## Optional reads

`quietly(event, read)` runs a read whose failure is swallowed (for example an optional panel) without letting it
change the visible id: the read gets its own copy of the trace, and every other local still reaches the request.
The copy reaches the read through its `event` argument only; code inside it that calls `getRequestEvent()` sees the
request's own trace.

```ts
const panel = await quietly(event, (inner) => loadPanel(inner)); // undefined on failure
```

## Export spans and metrics

The transport's `observe` callback reports every backend call with the trace id and the span id it sent, so the
product can record its own spans and metrics in OpenTelemetry; see [observe backend calls](observability.md).
