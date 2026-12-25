import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { requestEvent } from './testing.ts';
import { createTransport, type RouteMatcher, type UpstreamObservation } from './transport.ts';

const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
}));

const routes: RouteMatcher[] = [
  { method: 'POST', path: /^\/lookup$/, name: 'lookup', abortWithRequest: true },
  { method: 'POST', path: /^\/plain$/, name: 'plain' },
];

// A backend that never answers and records the signal its fetch received.
function setup(extra: { timeoutMs?: number; late?: Response } = {}) {
  const seen: UpstreamObservation[] = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const transport = createTransport({
    config,
    routes,
    timeoutMs: extra.timeoutMs,
    observe: (observation) => void seen.push(observation),
    send: () => ({
      origin: 'https://api.example',
      fetch: (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal);
        return extra.late ? Promise.resolve(extra.late) : new Promise<Response>(() => undefined);
      },
    }),
  });
  return { transport, seen, signals };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a browser abort aborts the upstream fetch of an abortWithRequest route and reports aborted, not timeout', async () => {
  const { transport, seen, signals } = setup({ timeoutMs: 5_000 });
  const browser = new AbortController();
  const event = requestEvent({ url: 'https://app.example/api/lookup', method: 'POST', signal: browser.signal });
  const call = transport.upstream(event, '/lookup', { method: 'POST', body: {} });
  const outcome = call.then(
    () => 'resolved',
    (error: { code?: string }) => error.code,
  );
  await settle(10);
  assert.strictEqual(signals[0]?.aborted, false);
  browser.abort();
  assert.strictEqual(await outcome, 'Bff.BackendUnavailable');
  assert.strictEqual(signals[0]?.aborted, true, 'the fetch was told to stop');
  assert.deepEqual(
    seen.map(({ route, outcome: how }) => [route, how]),
    [['lookup', 'aborted']],
  );
});

test('the timeout of an abortWithRequest route still reports timeout, with the request alive', async () => {
  const { transport, seen } = setup({ timeoutMs: 20 });
  const event = requestEvent({ url: 'https://app.example/api/lookup', method: 'POST', signal: new AbortController().signal });
  const error = await transport.upstream(event, '/lookup', { method: 'POST', body: {} }).catch((caught: { code?: string }) => caught);
  assert.strictEqual((error as { code?: string }).code, 'Bff.BackendUnavailable');
  assert.deepEqual(seen.map(({ outcome }) => outcome), ['timeout']);
});

test('a request that was already aborted never reaches a send port that waits, and reports aborted', async () => {
  const { transport, seen } = setup({ timeoutMs: 5_000 });
  const browser = new AbortController();
  browser.abort();
  const event = requestEvent({ url: 'https://app.example/api/lookup', method: 'POST', signal: browser.signal });
  const error = await transport.upstream(event, '/lookup', { method: 'POST', body: {} }).catch((caught: { code?: string }) => caught);
  assert.strictEqual((error as { code?: string }).code, 'Bff.BackendUnavailable');
  assert.deepEqual(seen.map(({ outcome }) => outcome), ['aborted']);
});

test('a route without abortWithRequest ignores the request signal', async () => {
  const { transport, signals } = setup({ timeoutMs: 60 });
  const browser = new AbortController();
  const event = requestEvent({ url: 'https://app.example/api/plain', method: 'POST', signal: browser.signal });
  const call = transport.upstream(event, '/plain', { method: 'POST', body: {} }).catch(() => undefined);
  browser.abort();
  await settle(10);
  assert.strictEqual(signals[0]?.aborted, false, 'the abort of the browser does not reach the fetch');
  await call;
  assert.strictEqual(signals[0]?.aborted, true, 'the timeout still does');
});

test('abortWithRequest must be a boolean', () => {
  assert.doesNotThrow(() => createTransport({ config, routes: [{ method: 'POST', path: /^\/lookup$/, abortWithRequest: true }] }));
  assert.throws(() => createTransport({ config, routes: [{ method: 'POST', path: /^\/lookup$/, abortWithRequest: 'yes' as never }] }), TypeError, 'abortWithRequest');
});
