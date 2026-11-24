# Test product code that uses the Kit

`@fabricatorsltd/tasselli-sveltekit-bff/testing` provides request events, a fake send port and Foundation response fixtures.
It runs under Vitest, `node:test` and workerd. Install the Kit as usual; import `/testing` from test files only.

## Request events

```ts
import { requestEvent } from '@fabricatorsltd/tasselli-sveltekit-bff/testing';

const event = requestEvent({
  url: 'https://app.example/orders?page=2',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ id: 1 }),
  cookies: { tz: 'Europe/Berlin' },
  locals: { trace },
  platform: undefined,
});

event.cookies.set('a', '1', { path: '/' });
event.cookieWrites;    // [{ name: 'a', value: '1', options: { path: '/' } }]; a deletion has value: undefined
event.responseHeaders; // headers passed to setHeaders
```

`event.fetch` throws unless you pass `fetch`, because backend calls go through the send port. The default client
address is `203.0.113.10`.

## The send port

The Kit reaches the backend only through a send port, `(event) => ({ origin, fetch })`. `fakeSend` answers from the
test instead of a backend and records every request:

```ts
import { fakeSend, foundationSuccessResponse } from '@fabricatorsltd/tasselli-sveltekit-bff/testing';

const { send, calls } = fakeSend([foundationSuccessResponse({ id: 1 })]); // a queue, consumed in order
const { send: echo } = fakeSend((request) => Response.json({ path: new URL(request.url).pathname }));

// after the code under test ran:
calls[0].method;          // 'GET'
await calls[0].text();    // request bodies stay readable
```

A request beyond the queue fails with `fakeSend: unexpected <method> <url>`, so an unexpected upstream call is
visible. The default origin is `https://backend.test`; pass `{ origin }` to change it.

## Foundation responses

| Fixture | Produces |
| --- | --- |
| `foundationSuccessResponse(value, { status, traceId, presentation })` | `{ isSuccess: true, value, error: null }`, `X-Fabricators-TraceId`, and with `presentation` the `Content-Language`, `x-resolved-locale` and `x-resolved-timezone` headers |
| `foundationErrorResponse(code, init)` | `{ isSuccess: false, value: null, error: { code, description, type }, traceId }` with `X-Fabricators-TraceId` |
| `foundationErrorBody(code, init)` | the error body alone |

Error options: `status` (default 400), `description`, `type` (a value of `errorType`, default `Failure`),
`traceId` (default a fresh id; `null` omits it), `retryAfterSeconds` (writes `error.retryAfterSeconds` and
`Retry-After`, as Foundation does for a rate limit), `error` (members of a product error subtype, inside `error`)
and `extension` (product members at the top level of the envelope, for example a top-level `code` or `params`):

```ts
foundationErrorResponse('Orders.Locked', {
  status: 409,
  type: errorType.Conflict,
  extension: { code: 'Orders.Locked', params: { limit: 3 } },
});
```

`foundationContract` lists the Foundation header names and the Foundation version the fixtures describe (0.27.0).
The fixtures are written from the Foundation documentation and serializer types; fixtures captured from a running
host replace them in a later release.
