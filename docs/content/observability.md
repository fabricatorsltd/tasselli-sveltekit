# Observe backend calls

The transport takes an optional `observe` callback, called once for every backend call with bounded values only: no
URL, query, body, header, cookie, token, person or tenant. The Kit has no OpenTelemetry dependency; the product
bridges the reports to its own tracer, meter or logger. Without `observe` nothing is reported and nothing changes.

```ts
// src/lib/server/bff.ts
import { observeUpstream } from './observe';

export const bff = createBff({
  config,
  store,
  routes: [
    { method: 'GET', path: /^\/orders$/, query: /^\?page=[0-9]{1,4}$/, name: 'orders.list' },
    { method: 'POST', path: /^\/orders$/, idempotent: true, name: 'orders.create' },
  ],
  observe: observeUpstream,
});
```

`createTransport({ observe })` takes it the same way.

## What a report holds

`UpstreamObservation`, exported by `/transport`:

| Field | Value |
| --- | --- |
| `route` | the matched route's `name` (checked at creation when `observe` is set); `unnamed` for a route without one (the Kit's session and ceremony routes have none), `unmatched` when no route accepted the call |
| `operation` | on the Kit's own session calls only: `bind` (the context read that binds the browser), `sign_in` (a login step of the ceremonies other than the polls of an [approval](ceremonies.md#approval-with-the-device-key), the OIDC callback of a sign-in, an OIDC resume and the `{ userId, proof }` exchange), `refresh`, `step_up` (the elevation exchange) and `sign_out` (logout and revoke-all) |
| `method` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, or `OTHER` |
| `status` | the backend's HTTP status, when an answer arrived |
| `outcome` | `ok`, `error`, `timeout`, `aborted` or `not_dispatched` |
| `durationMs` | from the call to its outcome, the body read included; for a file, until its body has ended |
| `errorCode` | a Kit code (`Bff.*`, `Backend.RateLimited`, `Backend.RequestFailed`) or a Tasselli `Authentication.*` code the Kit knows; absent for any other code |
| `traceId` | the request's trace id |
| `spanId` | the span id sent in `traceparent`: the parent of the backend's server span |
| `backendTraceId` | the id the backend answered in `X-Tasselli-TraceId`, when valid |

The outcomes:

- `ok`: the call returned a result, a 304 or an allowed redirect included.
- `error`: the backend answered a failure, an answer the transport refused (a 3xx on a route without `redirect`, a
  malformed body, a `parse` that threw), or the network failed.
- `timeout`: the route's or the transport's `timeoutMs` ran out, before the answer or during its body.
- `aborted`: the send port or the runtime abandoned the call with an `AbortError` before the timeout, or the browser left a
  [file](transport.md#files) before its end.
- `not_dispatched`: nothing reached the backend: no route matched, the call was refused before the send, or a
  `dispatch` port attested it was never sent.

The route name is the only product text in a report, so give each route a short fixed name and never a path. A
backend code outside the closed list is left out because a backend chooses its codes, and a metric label must stay
bounded.

The callback runs synchronously after the outcome is known and before the caller gets the answer, so keep it cheap:
record and return. A [file](transport.md#files) is reported once, when its body has ended, with that outcome: `ok` for the
whole file, `error` when the backend broke off, `timeout` when either side stalled. The file of a `HEAD` request
is `aborted`; on Node without `createHandle` it is `ok`, since the adapter reads it. A throw is ignored, and so is the
rejection of a promise it returns; neither changes the call or is logged. One call of the transport is one report: a session call that refreshes first reports the refresh and the
call, and a call repeated after a binding recovery reports each attempt.

Not reported: the notification stream, the realtime relay, the unsubscribe forwarders and the honeypot, which do not
go through the BFF's transport.

## Bridge to OpenTelemetry

The product depends on `@opentelemetry/api` and registers an SDK; the Kit does not. A span per call and a duration
histogram:

```ts
// src/lib/server/observe.ts
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, metrics, trace, type Attributes } from '@opentelemetry/api';
import type { UpstreamObservation } from '@tasselli/sveltekit-bff/transport';

const tracer = trace.getTracer('app-bff');
const duration = metrics.getMeter('app-bff').createHistogram('tasselli.bff.upstream.duration', {
  unit: 'ms',
  description: 'Backend calls of the BFF, from the call to its outcome',
});

export function observeUpstream(call: UpstreamObservation): void {
  const attributes: Attributes = {
    'tasselli.bff.route': call.route,
    'tasselli.bff.outcome': call.outcome,
    'http.request.method': call.method,
  };
  if (call.operation) attributes['tasselli.bff.operation'] = call.operation;
  if (call.status !== undefined) attributes['http.response.status_code'] = call.status;
  if (call.errorCode) attributes['error.type'] = call.errorCode;
  duration.record(call.durationMs, attributes);

  if (!call.traceId || !call.spanId) return;
  // In the request's trace, beside the backend's server span: both name the span id the call sent as their parent.
  const parent = trace.setSpanContext(ROOT_CONTEXT, { traceId: call.traceId, spanId: call.spanId, traceFlags: TraceFlags.SAMPLED, isRemote: true });
  const end = Date.now();
  const span = tracer.startSpan(`${call.method} ${call.route}`, { kind: SpanKind.CLIENT, startTime: end - call.durationMs, attributes }, parent);
  if (call.backendTraceId && call.backendTraceId !== call.traceId) span.setAttribute('tasselli.backend.trace_id', call.backendTraceId);
  if (call.outcome !== 'ok') span.setStatus({ code: SpanStatusCode.ERROR });
  span.end(end);
}
```

The backend shares the BFF's trace only when it trusts it: `IncomingTraceContext = TraceContextTrust.Trusted` and the
same trace secret (see [trace](trace.md#call-the-backend)). Otherwise its spans carry their own trace id, which
`backendTraceId` reports. The transport always sends the trace as sampled (`-01`), so the example marks the parent
sampled too: with a parent-based sampler every client span is then recorded. The span id the call sent is not exported by any span, so Tempo shows the client span and
the backend's server span side by side under that missing parent, in one trace.

Every attribute above is bounded, so it is safe as a metric label. For logs, write one line per call whose outcome is
not `ok`, from the report's fields only.

## Send it to the collector of Tasselli .NET

Tasselli .NET 0.35 documents an OpenTelemetry Collector that sends metrics to Prometheus, traces to Tempo and logs to
Loki, with a Grafana dashboard and alert rules: the
[observability guide](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/content/observability.md#send-telemetry-to-prometheus-tempo-and-loki),
the [collector config](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/assets/observability/otel-collector.yaml),
the [Prometheus scrape config](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/assets/observability/prometheus.yml),
the [dashboard](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/assets/observability/tasselli-dashboard.json)
and the [alert rules](https://github.com/fabricatorsltd/tasselli-dotnet/blob/main/docs/assets/observability/tasselli-alerts.yaml).
These files ship with Tasselli 0.35.

A BFF on Node sends to the same collector. Start the OpenTelemetry Node SDK with OTLP over HTTP before the app loads
(with adapter-node, for example `node --import ./instrumentation.mjs build`), and configure it by environment:

```bash
OTEL_SERVICE_NAME=app-bff
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4318
```

With the collector's Prometheus exporter (`add_metric_suffixes: true`, `resource_to_telemetry_conversion`), the
histogram above reaches Prometheus as `tasselli_bff_upstream_duration_milliseconds_bucket`, with the labels
`tasselli_bff_route`, `tasselli_bff_outcome`, `tasselli_bff_operation`, `http_request_method`,
`http_response_status_code`, `error_type` and `service_name`. The Tasselli dashboard has no panel for it; add one, for
example the 95th percentile per route and the share of calls that did not end `ok`:

```promql
histogram_quantile(0.95, sum by (le, tasselli_bff_route) (rate(tasselli_bff_upstream_duration_milliseconds_bucket{service_name="app-bff"}[5m])))

sum(rate(tasselli_bff_upstream_duration_milliseconds_count{service_name="app-bff", tasselli_bff_outcome!="ok"}[5m]))
  / sum(rate(tasselli_bff_upstream_duration_milliseconds_count{service_name="app-bff"}[5m]))
```

A backend error the BFF passes to the browser counts as `error` here, a refused password included; filter on
`http_response_status_code` or `error_type` to tell backend faults from refusals.

## On Cloudflare Workers

The Node SDK does not run on Workers, so the host exports differently: from `observe`, through an exporter that uses
`fetch`, kept alive with `waitUntil`, or through the platform's own tracing and logs. The report is the same. On
Workers `performance.now()` advances only across I/O, so `durationMs` measures the wait for the backend, not the
Worker's own CPU time.
