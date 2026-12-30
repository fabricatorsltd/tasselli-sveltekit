import { getEventListeners } from 'node:events';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, assert, describe, onTestFinished, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { unsubscribeTimeoutMs } from '../../tasselli-bff/src/internal/unsubscribe.ts';
import { requestEvent } from './testing.ts';
import { createTransport, type RouteMatcher, type TransportOptions, type UpstreamObservation, type UpstreamOptions } from './transport.ts';
import { createUnsubscribeWorker } from './unsubscribe-worker.ts';

// What a finished backend call leaves behind: no timer, no listener on the browser's signal, no answer. Node only: it
// counts listeners and collects garbage.

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const timeoutMs = 30_000;
const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
}));
const routes: RouteMatcher[] = [{ method: 'GET', path: /^\/x$/, name: 'x', abortWithRequest: true }];

type Fetch = (init: RequestInit) => Promise<Response>;
interface Way {
  fetch: Fetch;
  options?: UpstreamOptions;
  /** Ends a call that waits: the browser's abort or the time limit. */
  then?: 'abort' | 'timeout';
  code: string | undefined;
  outcome: UpstreamObservation['outcome'];
  /** The answer's body was not read and must be cancelled. */
  cancels?: true;
}

const unsubscribeToken = `u1.${'A'.repeat(35)}.${'b'.repeat(43)}`;
const json = { 'content-type': 'application/json' };
let cancelled = 0;
// A body that has begun and does not end.
const endless = (init: RequestInit, status = 200, headers: Record<string, string> = json) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"a":'));
        init.signal?.addEventListener('abort', () => stream.error(init.signal!.reason), { once: true });
      },
      cancel() {
        cancelled++;
      },
    }),
    { status, headers },
  );
// Its own cancel fails, as a connection that already broke does.
const stubborn = () =>
  new Response(
    new ReadableStream<Uint8Array>({
      cancel() {
        cancelled++;
        return Promise.reject(new TypeError('already broken'));
      },
    }),
    { status: 302, headers: { location: '/y' } },
  );
const failing = () => new Response(new ReadableStream({ pull: (stream) => stream.error(new TypeError('reset')) }), { headers: json });
const never = () => new Promise<Response>(() => undefined);

const ways: Record<string, Way> = {
  'an answer read in full': { fetch: async () => new Response('{"a":1}', { headers: json }), code: undefined, outcome: 'ok' },
  'an answer without a body': { fetch: async () => new Response(null, { status: 204 }), code: undefined, outcome: 'ok' },
  'a refusal of the backend': { fetch: async () => new Response('{"code":"Orders.Closed"}', { status: 409, headers: json }), code: 'Orders.Closed', outcome: 'error' },
  'a body that is not JSON': { fetch: async () => new Response('{', { headers: json }), code: 'Bff.InvalidBackendResponse', outcome: 'error' },
  'a body cut off by the backend': { fetch: async () => failing(), code: 'Bff.BackendUnavailable', outcome: 'error' },
  'a refused redirect': { fetch: async (init) => endless(init, 302, { location: '/y' }), code: 'Bff.InvalidBackendResponse', outcome: 'error', cancels: true },
  'a refused redirect whose body cannot be cancelled': { fetch: async () => stubborn(), code: 'Bff.InvalidBackendResponse', outcome: 'error', cancels: true },
  'a resolved locale without its zone': { fetch: async (init) => endless(init, 200, { ...json, 'x-resolved-locale': 'en' }), code: 'Bff.InvalidBackendResponse', outcome: 'error', cancels: true },
  'an answer the strategy throws on': {
    fetch: async (init) => endless(init),
    options: {
      onResponse() {
        throw new TypeError('no');
      },
    },
    code: 'Bff.BackendUnavailable',
    outcome: 'error',
    cancels: true,
  },
  'a fetch that fails': { fetch: async () => Promise.reject(new TypeError('refused')), code: 'Bff.BackendUnavailable', outcome: 'error' },
  'a browser abort during the headers': { fetch: never, then: 'abort', code: 'Bff.BackendUnavailable', outcome: 'aborted' },
  'a browser abort during the body': { fetch: async (init) => endless(init), then: 'abort', code: 'Bff.BackendUnavailable', outcome: 'aborted' },
  'the time limit during the headers': { fetch: never, then: 'timeout', code: 'Bff.BackendUnavailable', outcome: 'timeout' },
  'the time limit during the body': { fetch: async (init) => endless(init), then: 'timeout', code: 'Bff.BackendUnavailable', outcome: 'timeout' },
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const turn = () => new Promise((resolve) => setImmediate(resolve));

function start(way: Way, extra: Partial<TransportOptions> = {}, viaDispatch = false) {
  const seen: UpstreamObservation[] = [];
  const signals: AbortSignal[] = [];
  const answers: WeakRef<Response>[] = [];
  const answer = async (init: RequestInit) => {
    signals.push(init.signal!);
    const response = await way.fetch(init);
    answers.push(new WeakRef(response));
    return response;
  };
  const transport = createTransport({
    config,
    routes,
    timeoutMs,
    observe: (observation) => void seen.push(observation),
    send: () => ({
      origin: 'https://api.example',
      fetch: (_input: RequestInfo | URL, init?: RequestInit) => answer(init!),
      ...(viaDispatch ? { dispatch: (_url: URL, init: RequestInit) => answer(init) } : {}),
    }),
    ...extra,
  });
  const browser = new AbortController();
  const event = requestEvent({ url: 'https://app.example/api/x', signal: browser.signal });
  // The transport listens on the request's own signal, which follows the browser's.
  const listening = event.request.signal;
  const code = transport.upstream(event, '/x', way.options).then(
    () => undefined,
    (error: { code?: string }) => error.code,
  );
  return { code, seen, signals, answers, browser, listening };
}

describe.each(Object.entries(ways))('%s', (_name, way) => {
  test.each([['fetch', false], ['dispatch', true]] as const)('releases the timer and the listener (%s)', async (_port, viaDispatch) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    cancelled = 0;
    const unhandled: unknown[] = [];
    const note = (error: unknown) => void unhandled.push(error);
    process.on('unhandledRejection', note);
    onTestFinished(() => void process.off('unhandledRejection', note));
    const call = start(way, {}, viaDispatch);
    if (way.then) {
      while (!call.signals.length) await turn();
      await turn();
      assert.strictEqual(vi.getTimerCount(), 1, 'the limit runs while the call does');
      assert.strictEqual(getEventListeners(call.listening, 'abort').length, 1);
      if (way.then === 'abort') call.browser.abort();
      else {
        await vi.advanceTimersByTimeAsync(timeoutMs - 1);
        assert.strictEqual(call.signals[0]!.aborted, false);
        await vi.advanceTimersByTimeAsync(1);
      }
    }
    assert.strictEqual(await call.code, way.code);
    assert.deepEqual(call.seen.map(({ outcome }) => outcome), [way.outcome]);
    assert.strictEqual(vi.getTimerCount(), 0, 'no timer is left');
    assert.strictEqual(getEventListeners(call.listening, 'abort').length, 0, 'no listener is left');
    assert.strictEqual(cancelled, way.cancels ? 1 : 0);
    assert.strictEqual(call.signals[0]!.aborted, way.then !== undefined, 'an ended call aborts nothing');
    await turn();
    assert.deepEqual(unhandled, [], 'no rejection is left unhandled');
    if (way.then) assert.strictEqual((call.signals[0]!.reason as DOMException).name, way.then === 'timeout' ? 'TimeoutError' : 'AbortError');
  });

  test('keeps no answer', async () => {
    const call = start(way, way.then === 'timeout' ? { timeoutMs: 20 } : {});
    if (way.then === 'abort') {
      while (!call.signals.length) await turn();
      await turn();
      call.browser.abort();
    }
    assert.strictEqual(await call.code, way.code);
    for (let index = 0; index < 20 && call.answers.some((answer) => answer.deref()); index++) {
      await turn();
      gc();
    }
    assert.deepEqual(call.answers.filter((answer) => answer.deref()), []);
  });
});

// A file outlives its call: what holds until its body ends, and nothing after it.
const chunk = new Uint8Array(3);
const fileEnds: Record<string, { outcome: UpstreamObservation['outcome']; end: (reader: ReadableStreamDefaultReader<Uint8Array>, call: { browser: AbortController; feed: ReadableStreamDefaultController<Uint8Array> }) => unknown }> = {
  'read in full': { outcome: 'ok', end: (_reader, { feed }) => feed.close() },
  'broken off by the backend': { outcome: 'error', end: (_reader, { feed }) => feed.error(new TypeError('reset')) },
  'cancelled by the browser': { outcome: 'aborted', end: (reader) => reader.cancel() },
  'aborted by the browser': { outcome: 'aborted', end: (_reader, { browser }) => browser.abort() },
  'stalled': { outcome: 'timeout', end: () => vi.advanceTimersByTimeAsync(timeoutMs) },
};

test.each(Object.entries(fileEnds))('a file %s leaves no timer and no listener', async (_name, { outcome, end }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const unhandled: unknown[] = [];
  const note = (error: unknown) => void unhandled.push(error);
  process.on('unhandledRejection', note);
  onTestFinished(() => void process.off('unhandledRejection', note));
  const seen: UpstreamObservation[] = [];
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const transport = createTransport({
    config,
    routes: [{ method: 'GET', path: /^\/x$/, download: true }],
    timeoutMs,
    observe: (observation) => void seen.push(observation),
    send: () => ({ origin: 'https://api.example', fetch: async () => new Response(new ReadableStream<Uint8Array>({ start: (controller) => void (feed = controller) })) }),
  });
  const browser = new AbortController();
  const event = requestEvent({ url: 'https://app.example/api/x', signal: browser.signal });
  const listening = event.request.signal;
  const reader = (await transport.upstream(event, '/x')).file!.body.getReader();
  for (let turn = 0; turn < 3; turn++) {
    feed.enqueue(chunk);
    await reader.read();
    assert.strictEqual(vi.getTimerCount(), 1, 'one limit, whatever the number of chunks');
    assert.strictEqual(getEventListeners(listening, 'abort').length, 1);
    await vi.advanceTimersByTimeAsync(timeoutMs - 1);
  }
  assert.deepEqual(seen, []);
  const rest = reader.read().then(({ done }) => done, () => 'failed');
  await end(reader, { browser, feed });
  assert.strictEqual(await rest, outcome === 'ok' || _name.startsWith('cancelled') ? true : 'failed');
  await turn();
  assert.deepEqual(seen.map((report) => report.outcome), [outcome]);
  assert.strictEqual(vi.getTimerCount(), 0);
  assert.strictEqual(getEventListeners(listening, 'abort').length, 0);
  assert.deepEqual(unhandled, []);
});

test('a pending call does not keep the process alive', async () => {
  const timers = vi.spyOn(globalThis, 'setTimeout');
  const call = start({ fetch: never, code: 'Bff.BackendUnavailable', outcome: 'aborted' });
  while (!call.signals.length) await turn();
  const index = timers.mock.calls.findIndex(([, delay]) => delay === timeoutMs);
  assert.strictEqual((timers.mock.results[index]!.value as NodeJS.Timeout).hasRef(), false);
  call.browser.abort();
  await call.code;
});

test('the unsubscribe Worker ends its time limit with the forward, and still cuts off one that hangs', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const during: number[] = [];
  let hang = false;
  const fetch = (_input: RequestInfo | URL, init?: RequestInit) => {
    during.push(vi.getTimerCount());
    if (!hang) return Promise.resolve(new Response(null));
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
  };
  const worker = createUnsubscribeWorker({
    config: defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendBinding: 'BACKEND', backendOrigin: 'https://api.internal', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' })),
  });
  const post = () =>
    worker.fetch(
      new Request(`https://app.example/notifications/unsubscribe/${unsubscribeToken}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '198.51.100.7' }, body: 'List-Unsubscribe=One-Click' }),
      { BACKEND: { fetch } },
    );
  assert.strictEqual((await post()).status, 200);
  assert.deepEqual([during, vi.getTimerCount()], [[1], 0]);
  hang = true;
  const hung = post();
  while (during.length < 2) await turn();
  await vi.advanceTimersByTimeAsync(unsubscribeTimeoutMs);
  assert.strictEqual((await hung).status, 200);
  assert.strictEqual(vi.getTimerCount(), 0);
});
