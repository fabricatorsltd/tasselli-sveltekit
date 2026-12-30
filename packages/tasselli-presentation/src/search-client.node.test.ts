import { afterEach, assert, beforeEach, test, vi } from 'vitest';
import { AppRequestError } from './client.ts';
import { createSearchClient, createUsageRecorder, type RecorderDocument, type RecorderWindow, type SearchHttp, type UsageKey } from './search-client.ts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
  // Jitter at its middle: a retry waits 6 seconds.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const hit = (overrides: Record<string, unknown> = {}) => ({ type: 'invoice', id: '142', title: 'INV-142', subtitle: null, link: '/invoices/142', score: 1, group: 'invoices', ...overrides });
const found = (overrides: Record<string, unknown> = {}) => ({ results: [hit()], incomplete: [], truncated: false, ...overrides });
const list = (overrides: Record<string, unknown> = {}) => ({ items: [{ kind: 'page', id: 'orders.list', title: 'Orders', subtitle: null, link: '/orders' }], optedOut: false, incomplete: false, ...overrides });
const failure = (status: number, code = 'Search.Unavailable') => new AppRequestError(code, 'backend', status);

interface Call {
  path: string;
  body: unknown;
  signal?: AbortSignal;
  ephemeral?: boolean;
  at: number;
}

// A client whose operations and reads answer from a script; the last step repeats. A step is a value, an Error or a function.
type Step = unknown;
function fakeClient(operations: Step[] = [found()], reads: Step[] = [list()]) {
  const calls: Call[] = [];
  const gets: Array<{ path: string; at: number }> = [];
  const kept: Array<{ path: string; body: unknown }> = [];
  // The person the client last saw; a test changes it to model a sign-out and another sign-in.
  const person = { id: 'person-a' as string | null };
  const answer = async (steps: Step[], signal?: AbortSignal) => {
    const next = steps.length > 1 ? steps.shift() : steps[0];
    const value = typeof next === 'function' ? await (next as (signal?: AbortSignal) => unknown)(signal) : next;
    if (value instanceof Error) throw value;
    return value;
  };
  const client: SearchHttp = {
    async operation(path, body, options) {
      calls.push({ path, body, signal: options?.signal, ephemeral: options?.ephemeral, at: Date.now() });
      return answer(operations, options?.signal);
    },
    async get<T>(path: string, init?: { signal?: AbortSignal }) {
      gets.push({ path, at: Date.now() });
      return (await answer(reads, init?.signal)) as T;
    },
    keepalive(path, body) {
      kept.push({ path, body });
      return true;
    },
    owner: () => person.id,
  };
  return { client, calls, gets, kept, person };
}

const aborted = () => new DOMException('The operation was cancelled.', 'AbortError');
// An operation that stays open until its signal aborts.
const hang = (signal?: AbortSignal) => new Promise((_, reject) => signal?.addEventListener('abort', () => reject(aborted())));

test('a search waits 120 ms after the last keystroke, sends the normalized text once and answers the checked results', async () => {
  const { client, calls } = fakeClient();
  const search = createSearchClient(client);
  const first = search.search('in');
  await vi.advanceTimersByTimeAsync(100);
  const second = search.search('  inv   14 ');
  await vi.advanceTimersByTimeAsync(119);
  assert.strictEqual(calls.length, 0, 'the second keystroke restarted the wait');
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(calls.map(({ path, body, ephemeral }) => ({ path, body, ephemeral })), [{ path: '/search', body: { query: 'inv 14' }, ephemeral: true }]);
  assert.strictEqual(await first, undefined, 'the older call is released without an answer');
  assert.deepEqual(await second, { results: [hit()], incomplete: [], truncated: false });
});

test('a new search aborts the request in flight, and cancel aborts it too', async () => {
  const { client, calls } = fakeClient([hang, found()]);
  const search = createSearchClient(client);
  const first = search.search('inv');
  await vi.advanceTimersByTimeAsync(120);
  assert.strictEqual(calls[0]!.signal!.aborted, false);
  const second = search.search('invo', { limit: 5 });
  assert.strictEqual(calls[0]!.signal!.aborted, true, 'aborted at once, before the debounce of the new one');
  assert.strictEqual(await first, undefined);
  await vi.advanceTimersByTimeAsync(120);
  assert.deepEqual(calls[1]!.body, { query: 'invo', limit: 5 });
  assert.strictEqual((await second)?.results.length, 1);
  const third = search.search('invoice');
  await vi.advanceTimersByTimeAsync(10);
  search.cancel();
  assert.strictEqual(await third, undefined);
  await vi.advanceTimersByTimeAsync(500);
  assert.strictEqual(calls.length, 2, 'a cancelled search that waited for its debounce is never sent');
});

test('the signal of a search ends it, unless a newer search replaced it', async () => {
  const { client, calls } = fakeClient([hang, found()]);
  const search = createSearchClient(client);
  const closed = new AbortController();
  const first = search.search('inv', { signal: closed.signal });
  await vi.advanceTimersByTimeAsync(120);
  closed.abort();
  assert.strictEqual(calls[0]!.signal!.aborted, true);
  assert.strictEqual(await first, undefined);
  const early = new AbortController();
  const waiting = search.search('invo', { signal: early.signal });
  early.abort();
  assert.strictEqual(await waiting, undefined);
  assert.strictEqual(await search.search('invo', { signal: early.signal }), undefined, 'an aborted signal sends nothing');
  const older = new AbortController();
  const stale = search.search('invoi', { signal: older.signal });
  const newer = search.search('invoic');
  older.abort();
  await vi.advanceTimersByTimeAsync(120);
  assert.strictEqual(await stale, undefined);
  assert.strictEqual((await newer)?.results.length, 1, 'the abort of the older signal left the newer search alone');
});

test('a text below the minimum is not sent and ends the search before it', async () => {
  const { client, calls } = fakeClient();
  const search = createSearchClient(client, { minimumLength: 3 });
  const waiting = search.search('abc');
  assert.strictEqual(await search.search(' ab '), undefined);
  assert.strictEqual(await waiting, undefined);
  assert.strictEqual(await search.search('a'.repeat(201)), undefined);
  assert.strictEqual(await search.search(undefined as never), undefined);
  await vi.advanceTimersByTimeAsync(500);
  assert.strictEqual(calls.length, 0);
});

test('the answer is checked again: unsafe links are dropped and a malformed answer rejects with 502', async () => {
  const { client } = fakeClient([
    found({ results: [hit({ link: 'https://evil.example' }), hit({ id: '1', link: '//evil.example' }), hit({ id: '2', link: '/\\evil' }), hit({ id: '3', title: '' }), hit({ id: '4', subtitle: 'x', extra: 1 }), 'x'] }),
    { results: 'none' },
  ]);
  const search = createSearchClient(client, { debounceMs: 0 });
  const first = search.search('inv');
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual((await first)!.results, [hit({ id: '4', subtitle: 'x' })]);
  const second = search.search('inv').catch((error: { status?: number }) => error);
  await vi.advanceTimersByTimeAsync(0);
  assert.strictEqual(((await second) as { status?: number }).status, 502);
});

test('a 404 stops search for good; another failure rejects and leaves search on', async () => {
  const { client, calls } = fakeClient([failure(404, 'Backend.RequestFailed'), failure(429, 'Backend.RateLimited'), found()]);
  const search = createSearchClient(client);
  const first = search.search('inv');
  await vi.advanceTimersByTimeAsync(120);
  assert.strictEqual(await first, undefined);
  assert.deepEqual(search.unavailable, { search: true, usage: false });
  assert.strictEqual(await search.search('invoice'), undefined);
  await vi.advanceTimersByTimeAsync(500);
  assert.strictEqual(calls.length, 1);

  const busy = fakeClient([failure(429, 'Backend.RateLimited'), found()]);
  const again = createSearchClient(busy.client);
  const limited = again.search('inv').catch((error: AppRequestError) => error);
  await vi.advanceTimersByTimeAsync(120);
  assert.strictEqual(((await limited) as AppRequestError).status, 429);
  const next = again.search('invo');
  await vi.advanceTimersByTimeAsync(120);
  assert.strictEqual((await next)?.results.length, 1);
});

test('the usage reads send a canonical query, check the list and stop after a 404', async () => {
  const { client, gets } = fakeClient([], [list(), list({ items: [{ kind: 'page', id: 'a b', title: 'x', subtitle: null, link: '/x' }, { kind: 'page', id: 'ok', title: 'x', subtitle: null, link: 'http://evil.example' }] }), failure(404, 'Backend.RequestFailed'), list()]);
  const search = createSearchClient(client);
  assert.strictEqual((await search.frequent())!.items.length, 1);
  assert.deepEqual((await search.recent({ kind: 'record', limit: 5 }))!.items, []);
  assert.deepEqual(gets.map(({ path }) => path), ['/api/usage/frequent', '/api/usage/recent?kind=record&limit=5']);
  assert.strictEqual(await search.frequent({ limit: 3 }), undefined);
  assert.deepEqual(search.unavailable, { search: false, usage: true });
  assert.strictEqual(await search.recent(), undefined);
  assert.strictEqual(gets.length, 3, 'nothing is sent after the 404');
  const open = createSearchClient(fakeClient([], [{ items: 1 }]).client);
  await open.frequent().then(
    () => assert.fail('a malformed list must reject'),
    (error: { status?: number }) => assert.strictEqual(error.status, 502),
  );
  await createSearchClient(fakeClient().client).frequent({ limit: 51 }).then(() => assert.fail('limit 51'), (error) => assert.instanceOf(error, TypeError));
});

test('forget, the setting and its change use the usage routes', async () => {
  const { client, calls, gets } = fakeClient([undefined], [{ enabled: false }]);
  const search = createSearchClient(client, { apiBase: '/bff' });
  await search.forget([{ kind: 'record', id: 'order:8812' }]);
  await search.forgetAll();
  await search.setUsageEnabled(true);
  assert.strictEqual(await search.usageEnabled(), false);
  assert.deepEqual(calls.map(({ path, body }) => [path, body]), [
    ['/usage/forget', { items: [{ kind: 'record', id: 'order:8812' }] }],
    ['/usage/forget', { all: true }],
    ['/usage/settings', { enabled: true }],
  ]);
  assert.deepEqual(gets.map(({ path }) => path), ['/bff/usage/settings']);
  await search.forget([]).then(() => assert.fail('empty'), (error) => assert.instanceOf(error, TypeError));
  await search.forget([{ kind: 'x' as never, id: 'a' }]).then(() => assert.fail('kind'), (error) => assert.instanceOf(error, TypeError));
});

test('the client checks its options', () => {
  const { client } = fakeClient();
  for (const bad of [{ minimumLength: 0 }, { minimumLength: 11 }, { maximumLength: 15 }, { debounceMs: -1 }, { debounceMs: 2001 }, { minimumLength: 1.5 }]) assert.throws(() => createSearchClient(client, bad), TypeError);
  assert.throws(() => createSearchClient({} as never), TypeError);
});

// --- the recorder -------------------------------------------------------------------------------------------------

function fakeDocument(state = 'visible') {
  const listeners = new Set<() => void>();
  const document: RecorderDocument & { visibilityState: string; set(next: string): void; count(): number } = {
    visibilityState: state,
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    set(next) {
      document.visibilityState = next;
      for (const listener of [...listeners]) listener();
    },
    count: () => listeners.size,
  };
  return document;
}

function fakeWindow() {
  const listeners = new Set<() => void>();
  const window: RecorderWindow & { hide(): void; count(): number } = {
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
    hide: () => listeners.forEach((listener) => listener()),
    count: () => listeners.size,
  };
  return window;
}

function recorder(steps: Step[] = [undefined], reads: Step[] = [{ enabled: true }], options: Parameters<typeof createUsageRecorder>[1] = {}) {
  const fake = fakeClient(steps, reads);
  const document = fakeDocument();
  const window = fakeWindow();
  const usage = createUsageRecorder(fake.client, { document, window, ...options });
  return { ...fake, document, window, usage };
}

const events = (calls: Call[]) => calls.map((call) => (call.body as { events: UsageKey[] }).events.map(({ kind, id }) => `${kind}:${id}`));

test('events wait for the flush interval, once per kind and id, and go out in one batch', async () => {
  const { usage, calls, gets } = recorder();
  usage.record('page', 'orders.list');
  usage.record('record', 'order:8812');
  usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(9_999);
  assert.strictEqual(calls.length, 0);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(events(calls), [['record:order:8812', 'page:orders.list']]);
  assert.strictEqual(calls[0]!.path, '/usage/events');
  assert.strictEqual(gets.length, 1, 'the setting is read once');
  usage.record('action', 'invoice.create');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(gets.length, 1);
});

test('a full batch goes out at once, and more than a batch goes out in batches of the same size', async () => {
  const { usage, calls } = recorder(undefined, undefined, { maxBatch: 3 });
  for (const id of ['a', 'b', 'c', 'd']) usage.record('page', id);
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(events(calls), [['page:a', 'page:b', 'page:c']]);
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(calls).at(-1), ['page:d']);
});

test('the queue keeps 64 events and drops the oldest', async () => {
  const { usage, calls } = recorder(undefined, undefined, { maxBatch: 32, flushInterval: 60_000 });
  usage.record('page', 'first');
  vi.spyOn(Math, 'random');
  // Fill without ever reaching a batch: the flush stays pending while the setting is read.
  for (let index = 0; index < 70; index++) usage.record('record', `r${index}`);
  await vi.advanceTimersByTimeAsync(0);
  await usage.flush();
  const sent = events(calls).flat();
  assert.strictEqual(sent.length, 64 - 0, 'two batches of at most 32 hold 64 events');
  assert.notInclude(sent, 'page:first');
  assert.include(sent, 'record:r69');
});

test('an event that breaks the grammar is dropped, and a call never throws', async () => {
  const { usage, calls } = recorder();
  usage.record('page' as never, '');
  usage.record('page', 'a b');
  usage.record('other' as never, 'a');
  usage.record('page', 'a'.repeat(201));
  usage.record('page', 7 as never);
  usage.record('page', 'ok');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(calls), [['page:ok']]);
});

test('a person who opted out records nothing, and the setting is not read again', async () => {
  const { usage, calls, gets } = recorder(undefined, [{ enabled: false }]);
  usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  usage.record('page', 'orders.new');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(gets.length, 1);
  usage.setEnabled(true);
  usage.record('page', 'orders.new');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(calls), [['page:orders.new']]);
  usage.setEnabled(false);
  usage.record('page', 'x');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(calls.length, 1);
});

test('a 409 on the setting (staff acting as the person), or a 404, stops the recorder for good', async () => {
  for (const status of [409, 404, 403, 401]) {
    const { usage, calls, gets } = recorder(undefined, [failure(status, 'Impersonation.ActorRefused')]);
    usage.record('page', 'orders.list');
    await vi.advanceTimersByTimeAsync(10_000);
    usage.record('page', 'orders.new');
    await vi.advanceTimersByTimeAsync(10_000);
    assert.deepEqual([calls.length, gets.length], [0, 1], String(status));
  }
});

test('another failure to read the setting leaves the host to decide: events are sent', async () => {
  const { usage, calls } = recorder(undefined, [failure(503)]);
  usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(calls.length, 1);
});

test('the page becoming hidden sends what is queued', async () => {
  const { usage, calls, document } = recorder();
  usage.record('page', 'orders.list');
  document.set('hidden');
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(events(calls), [['page:orders.list']]);
  usage.record('page', 'orders.new');
  document.set('visible');
  await vi.advanceTimersByTimeAsync(100);
  assert.strictEqual(calls.length, 1, 'becoming visible sends nothing');
});

test('a failed batch is retried once after 2 to 10 seconds and then dropped', async () => {
  const { usage, calls } = recorder([failure(503), failure(503), undefined]);
  usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(calls.length, 1);
  await vi.advanceTimersByTimeAsync(5_999);
  assert.strictEqual(calls.length, 1, 'the retry waits the jittered 6 seconds');
  await vi.advanceTimersByTimeAsync(1);
  assert.strictEqual(calls.length, 2);
  assert.deepEqual(events(calls), [['page:orders.list'], ['page:orders.list']]);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.strictEqual(calls.length, 2, 'dropped after the second failure');
});

test('a retry waits between 2 and 10 seconds whatever the jitter', async () => {
  for (const [random, early, late] of [[0, 1_999, 2_000], [0.999999, 1_999, 10_000]] as const) {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const { usage, calls } = recorder([failure(503), undefined]);
    usage.record('page', 'orders.list');
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(early);
    assert.strictEqual(calls.length, 1, `not before ${early} ms`);
    await vi.advanceTimersByTimeAsync(late - early);
    assert.strictEqual(calls.length, 2, `by ${late} ms`);
    usage.stop();
  }
});

test('a 400 is dropped without a retry, and a 401, 403 or 404 stops the recorder', async () => {
  const bad = recorder([failure(400, 'Usage.InvalidInput'), undefined]);
  bad.usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(10_000);
  await vi.advanceTimersByTimeAsync(30_000);
  assert.strictEqual(bad.calls.length, 1);
  bad.usage.record('page', 'b');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(bad.calls.length, 2, 'it keeps recording');
  for (const status of [401, 403, 404]) {
    const gone = recorder([failure(status, 'Usage.Forbidden')]);
    gone.usage.record('page', 'a');
    await vi.advanceTimersByTimeAsync(10_000);
    gone.usage.record('page', 'b');
    await vi.advanceTimersByTimeAsync(60_000);
    assert.strictEqual(gone.calls.length, 1, String(status));
  }
});

test('a batch the access policy refuses is dropped, never sent again, and the recorder pauses longer each time', async () => {
  const denied = failure(403, 'Authentication.AccessDenied');
  const { usage, calls, gets } = recorder([denied, denied, undefined, denied, undefined], undefined, { maxBatch: 2 });
  usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(calls), [['page:a']]);
  // Paused for 20 seconds (twice the interval at the jitter's middle): neither the size, a hidden page nor flush() sends.
  usage.record('page', 'b');
  usage.record('page', 'c');
  usage.record('page', 'd');
  await usage.flush();
  await vi.advanceTimersByTimeAsync(19_999);
  assert.strictEqual(calls.length, 1);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(events(calls).slice(1), [['page:b', 'page:c']], 'the queue goes on, without the refused batch; one refusal ends the round');
  await vi.advanceTimersByTimeAsync(39_999);
  assert.strictEqual(calls.length, 2, 'then four times');
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(events(calls).slice(2), [['page:d']]);
  // A batch that passed starts the pauses over.
  usage.record('page', 'e');
  await vi.advanceTimersByTimeAsync(10_000);
  usage.record('page', 'f');
  await vi.advanceTimersByTimeAsync(19_999);
  assert.strictEqual(calls.length, 4);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(events(calls).slice(3), [['page:e'], ['page:f']]);
  assert.strictEqual(gets.length, 1, 'the setting is not read again');
});

test('a batch that waits for its retry when a pause begins is dropped with the refused one', async () => {
  const { usage, calls } = recorder([failure(502), failure(403, 'Authentication.AccessDenied'), undefined], undefined, { maxBatch: 1, flushInterval: 60_000 });
  usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(1_000);
  usage.record('page', 'b');
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual(events(calls), [['page:a'], ['page:b']], 'no retry inside the pause');
  usage.record('page', 'c');
  await vi.advanceTimersByTimeAsync(120_000);
  assert.deepEqual(events(calls), [['page:a'], ['page:b'], ['page:c']]);
});

test('a policy the host cannot read pauses the recorder as a refused place does; any other 503 is retried once', async () => {
  const { usage, calls } = recorder([failure(503, 'Authentication.AccessPolicyUnavailable'), undefined]);
  usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(10_000);
  usage.record('page', 'b');
  await vi.advanceTimersByTimeAsync(19_999);
  assert.deepEqual(events(calls), [['page:a']]);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(events(calls), [['page:a'], ['page:b']]);
  const other = recorder([failure(503, 'Usage.Unavailable'), undefined]);
  other.usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(20_000);
  assert.deepEqual(events(other.calls), [['page:a'], ['page:a']]);
});

test('a pause is jittered and never longer than five minutes', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0.999);
  const { usage, calls } = recorder([failure(403, 'Authentication.AccessDenied')], undefined, { flushInterval: 60_000 });
  for (let index = 0; index < 8; index++) usage.record('page', `p${index}`);
  await vi.advanceTimersByTimeAsync(60_000);
  for (let round = 1; round < 6; round++) {
    usage.record('page', `r${round}`);
    const sent = calls.length;
    await vi.advanceTimersByTimeAsync(300_000);
    assert.strictEqual(calls.length, sent + 1, `round ${round}: once, within five minutes`);
  }
  usage.stop();
});

test('a setting the access policy refuses is read again after the pause, and nothing is sent before it answers', async () => {
  const { usage, calls, gets } = recorder(undefined, [failure(403, 'Authentication.AccessDenied'), { enabled: true }]);
  usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(0);
  usage.record('page', 'b');
  await vi.advanceTimersByTimeAsync(19_999);
  assert.deepEqual([calls.length, gets.length], [0, 1], 'one read, whatever is recorded meanwhile');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual([events(calls), gets.length], [[['page:a', 'page:b']], 2]);

  const optedOut = recorder(undefined, [failure(403, 'Authentication.AccessDenied'), { enabled: false }]);
  optedOut.usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(60_000);
  assert.deepEqual([optedOut.calls.length, optedOut.gets.length], [0, 2], 'the person had turned it off');
});

test('another person signed in during a pause starts without it', async () => {
  const { usage, calls, person } = recorder([failure(403, 'Authentication.AccessDenied'), undefined]);
  usage.record('page', 'a');
  await vi.advanceTimersByTimeAsync(10_000);
  person.id = 'person-b';
  usage.record('page', 'b');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(calls), [['page:a'], ['page:b']]);
});

test('pagehide sends the rest with keepalive, at most 32 events and 8 KiB, and never retries', async () => {
  const { usage, calls, kept, window } = recorder(undefined, undefined, { maxBatch: 32, flushInterval: 60_000 });
  for (let index = 0; index < 40; index++) usage.record('record', `r${index}`);
  await vi.advanceTimersByTimeAsync(0);
  window.hide();
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(kept[0]!.path, '/usage/events');
  const sent = (kept[0]!.body as { events: UsageKey[] }).events;
  assert.strictEqual(sent.length, 8 + 0, 'the batch of 32 had already left; the 8 left over go with keepalive');
  assert.strictEqual(calls.length, 1);
  await vi.advanceTimersByTimeAsync(120_000);
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(calls.length, 1);
});

test('a keepalive batch is trimmed to 32 events and to 8 KiB, keeping the newest', async () => {
  const wide = recorder(undefined, [{ enabled: true }], { maxBatch: 32, flushInterval: 60_000 });
  // Held back: the setting never answers, so nothing leaves before the pagehide.
  const held = recorder(undefined, [() => new Promise(() => undefined)], { maxBatch: 32, flushInterval: 60_000 });
  for (let index = 0; index < 50; index++) held.usage.record('record', `r${index}`.padEnd(200, 'x'));
  held.window.hide();
  const body = held.kept[0]!.body as { events: UsageKey[] };
  assert.isAtMost(body.events.length, 32);
  assert.isAtMost(new TextEncoder().encode(JSON.stringify(body)).byteLength, 8 * 1024);
  assert.strictEqual(body.events.at(-1)!.id.startsWith('r49'), true, 'the newest events are the ones kept');
  assert.strictEqual(wide.kept.length, 0);
  // Nothing queued: nothing sent.
  const empty = recorder();
  empty.window.hide();
  assert.strictEqual(empty.kept.length, 0);
});

test('a batch waiting for its retry goes out with keepalive on pagehide', async () => {
  const { usage, calls, kept, window } = recorder([failure(503)]);
  usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  window.hide();
  assert.deepEqual(kept.map(({ body }) => (body as { events: UsageKey[] }).events), [[{ kind: 'page', id: 'orders.list' }]]);
  await vi.advanceTimersByTimeAsync(60_000);
  assert.strictEqual(calls.length, 1);
});

test('two flushes that start together send one batch at a time, in order', async () => {
  let answerFirst: (value: unknown) => void = () => undefined;
  const { usage, calls } = recorder([() => new Promise((resolve) => (answerFirst = resolve)), undefined], undefined, { maxBatch: 1 });
  usage.record('page', 'orders.list');
  usage.record('page', 'orders.new');
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(events(calls), [['page:orders.list']], 'the second batch waits for the first');
  answerFirst(undefined);
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(events(calls), [['page:orders.list'], ['page:orders.new']]);
});

test('a batch the client answers as stale is dropped with everything held and never retried', async () => {
  let answerFirst: (value: unknown) => void = () => undefined;
  const { usage, calls, kept, window } = recorder([() => new Promise((resolve) => (answerFirst = resolve)), undefined]);
  usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  // Queued while the first batch is out, then the client says the person changed under that call.
  usage.record('page', 'orders.new');
  answerFirst(new AppRequestError('Bff.StaleResponse', 'bff', 0));
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(events(calls), [['page:orders.list']]);
  await vi.advanceTimersByTimeAsync(60_000);
  window.hide();
  assert.strictEqual(calls.length, 1, 'no retry, and the other event was dropped');
  assert.strictEqual(kept.length, 0, 'nothing held goes out with keepalive');
});

test('another person signed in: what was held for the first is dropped before any batch, retry or keepalive', async () => {
  // Queued, then the person changes before the flush.
  const queued = recorder();
  queued.usage.record('page', 'orders.list');
  queued.person.id = 'person-b';
  await vi.advanceTimersByTimeAsync(10_000);
  queued.window.hide();
  assert.deepEqual([queued.calls.length, queued.kept.length], [0, 0]);
  queued.usage.record('page', 'invoices.list');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(queued.calls), [['page:invoices.list']], 'the new person records their own');
  assert.strictEqual(queued.gets.length, 2, 'the setting is read again for the new person');

  // Waiting for a retry, then signed out.
  const retrying = recorder([failure(503), undefined]);
  retrying.usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  retrying.person.id = null;
  await vi.advanceTimersByTimeAsync(60_000);
  retrying.window.hide();
  assert.deepEqual([retrying.calls.length, retrying.kept.length], [1, 0]);

  // Recorded for one person, the page leaves under another.
  const leaving = recorder();
  leaving.usage.record('page', 'orders.list');
  leaving.person.id = 'person-b';
  leaving.window.hide();
  assert.strictEqual(leaving.kept.length, 0);

  // Events recorded while nobody is signed in, after a sign-out, never go out under the next person.
  const between = recorder();
  between.usage.record('page', 'orders.list');
  between.person.id = null;
  between.usage.record('page', 'x');
  between.person.id = 'person-b';
  await vi.advanceTimersByTimeAsync(10_000);
  between.window.hide();
  assert.deepEqual([between.calls.length, between.kept.length], [0, 0]);
  between.usage.record('page', 'y');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(between.calls), [['page:y']]);

  // An event recorded before any state named a person goes to the first person named.
  const early = recorder();
  early.person.id = null;
  early.usage.record('page', 'orders.list');
  early.person.id = 'person-a';
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(early.calls), [['page:orders.list']]);
});

test('an opt-out read for one person does not hold the next, and a late answer about the first decides nothing', async () => {
  const optedOut = recorder(undefined, [{ enabled: false }, { enabled: true }]);
  optedOut.usage.record('page', 'orders.list');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.strictEqual(optedOut.calls.length, 0);
  optedOut.person.id = 'person-b';
  optedOut.usage.record('page', 'invoices.list');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(optedOut.calls), [['page:invoices.list']]);

  let answerFirst: (value: unknown) => void = () => undefined;
  const late = recorder(undefined, [() => new Promise((resolve) => (answerFirst = resolve)), { enabled: true }]);
  late.usage.record('page', 'orders.list');
  late.person.id = 'person-b';
  late.usage.record('page', 'invoices.list');
  answerFirst({ enabled: false });
  await vi.advanceTimersByTimeAsync(10_000);
  assert.deepEqual(events(late.calls), [['page:invoices.list']], 'the first person\'s opt-out did not turn the second off');
});

test('stop sends what is queued, removes its listeners and ends its timers', async () => {
  const { usage, kept, document, window, calls } = recorder();
  usage.record('page', 'orders.list');
  usage.stop();
  assert.strictEqual(kept.length, 1);
  assert.deepEqual([document.count(), window.count()], [0, 0]);
  usage.record('page', 'orders.new');
  await vi.advanceTimersByTimeAsync(120_000);
  assert.strictEqual(calls.length, 0);
  usage.stop();
});

test('the recorder checks its options', () => {
  const { client } = fakeClient();
  for (const bad of [{ maxBatch: 0 }, { maxBatch: 33 }, { flushInterval: 999 }, { flushInterval: 60_001 }]) assert.throws(() => createUsageRecorder(client, bad), TypeError);
  assert.throws(() => createUsageRecorder({} as never), TypeError);
  assert.throws(() => createUsageRecorder({ ...client, owner: undefined } as never), TypeError, undefined, 'it needs the owner of the client');
});
