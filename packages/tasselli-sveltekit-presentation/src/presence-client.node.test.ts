import { afterEach, assert, beforeEach, test, vi } from 'vitest';
import { AppRequestError } from './client.ts';
import { trackPresence, type PresenceClient, type PresenceDocument, type PresenceEventSource, type PresenceSnapshot, type PresenceWindow, type TrackPresenceOptions } from './presence-client.ts';

const clientId = 'AAAAAAAAAAAAAAAAAAAAAA';
const viewer = (userId: string, state: 'viewing' | 'editing' = 'viewing') => ({ subject: { authority: 'https://id.example', userId }, state, self: false });
const snapshot = (overrides: Partial<PresenceSnapshot> = {}): PresenceSnapshot => ({ viewers: [], truncated: false, beatIntervalSeconds: 20, ...overrides });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
  // Jitter at its middle: a factor of exactly one.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeDocument(state = 'visible') {
  const listeners = new Set<() => void>();
  const document: PresenceDocument & { visibilityState: string; set(next: string): void; count(): number } = {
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
  const listeners = { pagehide: new Set<(event: { persisted?: boolean }) => void>(), pageshow: new Set<(event: { persisted?: boolean }) => void>() };
  const window: PresenceWindow & { fire(type: 'pagehide' | 'pageshow', persisted?: boolean): void; count(): number } = {
    addEventListener: (type, listener) => void listeners[type].add(listener),
    removeEventListener: (type, listener) => void listeners[type].delete(listener),
    fire: (type, persisted) => listeners[type].forEach((listener) => listener({ persisted })),
    count: () => listeners.pagehide.size + listeners.pageshow.size,
  };
  return window;
}

function fakeSource() {
  const handlers: Record<string, Array<() => void>> = {};
  const source: PresenceEventSource & { url: string; closed: boolean; emit(type: 'presence' | 'denied'): void } = {
    url: '',
    closed: false,
    addEventListener: (type, listener) => void (handlers[type] ??= []).push(listener),
    close: () => void (source.closed = true),
    emit: (type) => handlers[type]?.forEach((listener) => listener()),
  };
  return source;
}

type Step = PresenceSnapshot | Error;

// A client whose beats and reads answer from a script; the last step repeats.
function fakeClient(script: Step[] = [snapshot()], reads: Step[] = [snapshot()]) {
  const beats: Array<{ path: string; body: unknown; at: number }> = [];
  const gets: Array<{ path: string; at: number }> = [];
  const leaves: Array<{ path: string; body: unknown }> = [];
  const answer = (steps: Step[]) => {
    const next = steps.length > 1 ? steps.shift()! : steps[0]!;
    if (next instanceof Error) throw next;
    return next;
  };
  const client: PresenceClient = {
    async operation(path, body) {
      beats.push({ path, body, at: Date.now() });
      return answer(script);
    },
    async get<T>(path: string) {
      gets.push({ path, at: Date.now() });
      return answer(reads) as T;
    },
    keepalive(path, body) {
      leaves.push({ path, body });
      return true;
    },
  };
  return { client, beats, gets, leaves };
}

const failure = (status: number, code = 'Presence.Unavailable', extra: { retryAfterSeconds?: number } = {}) => new AppRequestError(code, 'backend', status, extra);

function track(client: PresenceClient, options: Partial<TrackPresenceOptions> = {}) {
  const changes: PresenceSnapshot[] = [];
  const errors: Array<[unknown, boolean]> = [];
  const document = fakeDocument();
  const window = fakeWindow();
  const stop = trackPresence(client, { type: 'order', id: '8812', clientId, onChange: (value) => changes.push(value), onError: (error, stopped) => errors.push([error, stopped]), document, window, ...options });
  return { stop, changes, errors, document, window };
}

const seconds = (value: number) => vi.advanceTimersByTimeAsync(value * 1000);

test('the first beat goes at once with the client id and the viewing state, and the answer reaches onChange', async () => {
  const { client, beats } = fakeClient([snapshot({ viewers: [viewer('u1')] })]);
  const { changes, stop } = track(client);
  await seconds(0);
  assert.deepEqual(beats, [{ path: '/presence/order/8812/beat', body: { clientId, state: 'viewing' }, at: Date.now() }]);
  assert.deepEqual(changes.map((value) => value.viewers.length), [1]);
  stop();
});

test('it beats every interval the host answered and calls onChange only when the viewers differ', async () => {
  const { client, beats } = fakeClient([snapshot({ beatIntervalSeconds: 10 }), snapshot({ beatIntervalSeconds: 10 }), snapshot({ beatIntervalSeconds: 10, viewers: [viewer('u1')] })]);
  const { changes, stop } = track(client);
  await seconds(0);
  await seconds(9.9);
  assert.strictEqual(beats.length, 1, 'not before the answered interval (10 s, not the default 20 s)');
  await seconds(0.2);
  assert.strictEqual(beats.length, 2);
  await seconds(10);
  assert.strictEqual(beats.length, 3);
  assert.strictEqual(changes.length, 2, 'the same viewers twice make one change');
  stop();
});

test('a change of editing() sends a beat with the new state, no earlier than the write spacing after the last beat', async () => {
  const { client, beats } = fakeClient();
  let unsaved = false;
  const { stop } = track(client, { editing: () => unsaved });
  await seconds(0);
  await seconds(2);
  unsaved = true;
  await seconds(1);
  assert.strictEqual(beats.length, 1, 'inside the 5 seconds after the first beat');
  await seconds(2.1);
  assert.strictEqual(beats.length, 1, 'the write spacing and its margin are not over at 5 seconds');
  await seconds(1);
  assert.strictEqual(beats.length, 2);
  assert.deepEqual(beats[1]!.body, { clientId, state: 'editing' });
  assert.closeTo(beats[1]!.at - beats[0]!.at, 6_000, 5, 'the write spacing and a margin of one second after the first answer');
  unsaved = false;
  await seconds(6.1);
  assert.deepEqual(beats.at(-1)!.body, { clientId, state: 'viewing' }, 'saved: the others stop seeing unsaved changes');
  stop();
});

test('a hidden page stops beating unless it has unsaved changes, and a visible page beats again at once', async () => {
  const { client, beats } = fakeClient();
  let unsaved = false;
  const { document, stop } = track(client, { editing: () => unsaved });
  await seconds(0);
  document.set('hidden');
  await seconds(60);
  assert.strictEqual(beats.length, 1, 'hidden and viewing: no beats');
  document.set('visible');
  await seconds(0);
  assert.strictEqual(beats.length, 2, 'back to the page: at once');
  document.set('hidden');
  unsaved = true;
  await seconds(1);
  await seconds(6);
  const afterEdit = beats.length;
  assert.deepEqual(beats.at(-1)!.body, { clientId, state: 'editing' }, 'a change of state beats even from a hidden page');
  await seconds(20);
  await seconds(20);
  assert.strictEqual(beats.length, afterEdit + 2, 'hidden and editing: the chain goes on every interval');
  stop();
});

test('coming back to the page within the write spacing waits for it', async () => {
  const { client, beats } = fakeClient();
  const { document, stop } = track(client);
  await seconds(0);
  document.set('hidden');
  await seconds(1);
  document.set('visible');
  await seconds(0);
  assert.strictEqual(beats.length, 1);
  await seconds(5.1);
  assert.strictEqual(beats.length, 2);
  assert.closeTo(beats[1]!.at - beats[0]!.at, 6_000, 5);
  stop();
});

test('pagehide leaves with keepalive and a return from the back-forward cache joins again', async () => {
  const { client, beats, leaves } = fakeClient();
  const { window, stop } = track(client);
  await seconds(0);
  window.fire('pagehide');
  assert.deepEqual(leaves, [{ path: '/presence/order/8812/leave', body: { clientId } }]);
  await seconds(60);
  assert.strictEqual(beats.length, 1, 'no beats while the page is in the cache');
  window.fire('pageshow', false);
  await seconds(1);
  assert.strictEqual(beats.length, 1, 'a pageshow that is not from the cache changes nothing');
  window.fire('pageshow', true);
  await seconds(0);
  assert.strictEqual(beats.length, 2);
  stop();
  assert.strictEqual(leaves.length, 2, 'stop leaves too');
});

test('stop leaves once, clears every timer and listener and ignores an answer still in flight', async () => {
  let release: (value: PresenceSnapshot) => void = () => undefined;
  const leaves: unknown[] = [];
  const client: PresenceClient = {
    operation: () => new Promise((resolve) => (release = resolve as typeof release)),
    get: (async () => snapshot()) as PresenceClient['get'],
    keepalive: (path) => (leaves.push(path), true),
  };
  const { document, window, changes, stop } = track(client);
  await seconds(0);
  stop();
  stop();
  release(snapshot({ viewers: [viewer('u1')] }));
  await seconds(0);
  assert.deepEqual(changes, [], 'nothing after stop');
  assert.deepEqual(leaves, ['/presence/order/8812/leave'], 'the beat that was out when the page stopped is taken back, once');
  assert.deepEqual([document.count(), window.count(), vi.getTimerCount()], [0, 0, 0]);
});

test('404, 401, 400 and 403 stop the helper without a leave; each reaches onError as stopped', async () => {
  for (const status of [404, 401, 400, 403]) {
    const { client, beats, leaves } = fakeClient([failure(status, 'Presence.NotFound')]);
    const { errors, document, window } = track(client);
    await seconds(0);
    await seconds(120);
    assert.strictEqual(beats.length, 1, String(status));
    assert.deepEqual(errors.map(([error, stopped]) => [(error as AppRequestError).status, stopped]), [[status, true]]);
    assert.deepEqual(leaves, []);
    assert.deepEqual([document.count(), window.count(), vi.getTimerCount()], [0, 0, 0]);
  }
});

test('a 403 of the access policy backs off and comes back with the same beat; the page keeps its presence', async () => {
  const denied = failure(403, 'Authentication.AccessDenied');
  const { client, beats, leaves } = fakeClient([snapshot(), denied, denied, snapshot({ viewers: [viewer('u1')] })]);
  const { errors, changes, document, stop } = track(client);
  await seconds(0);
  await seconds(20);
  assert.deepEqual(errors, [[denied, false]], 'told, and not stopped');
  await seconds(39);
  // Shown again inside the wait: the wait stands.
  document.set('hidden');
  document.set('visible');
  await seconds(0);
  assert.strictEqual(beats.length, 2, 'twice the interval at the jitter\'s middle');
  await seconds(1);
  assert.strictEqual(beats.length, 3);
  await seconds(79);
  assert.strictEqual(beats.length, 3, 'then four times');
  await seconds(1);
  assert.strictEqual(beats.length, 4);
  assert.strictEqual(changes.length, 2, 'back');
  await seconds(20);
  assert.strictEqual(beats.length, 5, 'the regular interval again');
  assert.strictEqual(leaves.length, 0);
  stop();
});

test('a read the access policy refuses reaches onError and the beats go on; the code with another status stops as before', async () => {
  const source = fakeSource();
  const { client, beats } = fakeClient([snapshot()], [failure(403, 'Authentication.AccessDenied')]);
  const { errors, stop } = track(client, { stream: true, eventSource: () => source });
  await seconds(0);
  source.emit('presence');
  await seconds(20);
  assert.deepEqual([errors.map(([, stopped]) => stopped), beats.length, source.closed], [[false], 2, false]);
  stop();
  const other = fakeClient([failure(401, 'Authentication.AccessDenied')]);
  const signedOut = track(other.client);
  await seconds(120);
  assert.deepEqual([signedOut.errors.map(([, stopped]) => stopped), other.beats.length], [[true], 1]);
});

test('while the beats wait after a refusal, or a read was refused, stream events read nothing until a beat passes', async () => {
  const denied = failure(403, 'Authentication.AccessDenied');
  const source = fakeSource();
  const { client, beats, gets } = fakeClient([snapshot(), denied, snapshot()], [denied, snapshot()]);
  const { stop } = track(client, { stream: true, eventSource: () => source });
  const busy = async (span: number) => {
    for (let second = 0; second < span; second++) {
      source.emit('presence');
      await seconds(1);
    }
  };
  await seconds(0);
  await busy(19);
  assert.strictEqual(gets.length, 1, 'one refused read, then none');
  await busy(40);
  assert.deepEqual([beats.length, gets.length], [2, 1], 'the refused beat waits 40 seconds, and the reads with it');
  await busy(3);
  assert.strictEqual(beats.length, 3);
  assert.isAtLeast(gets.length, 2, 'the beat passed: events read again');
  stop();
  // A refused beat stops them with no refused read before.
  const other = fakeSource();
  const beat = fakeClient([denied], [snapshot()]);
  const outside = track(beat.client, { stream: true, eventSource: () => other });
  await seconds(0);
  other.emit('presence');
  await seconds(5);
  assert.deepEqual([beat.beats.length, beat.gets.length], [1, 0]);
  outside.stop();
});

test('while the beats back off after any other failure, stream events still read the viewers', async () => {
  for (const error of [failure(409, 'Presence.TooManyResources'), failure(429, 'Bff.RateLimited'), failure(503)]) {
    const source = fakeSource();
    const { client, beats, gets } = fakeClient([error, snapshot()], [snapshot({ viewers: [viewer('u1')] })]);
    const { changes, stop } = track(client, { stream: true, eventSource: () => source });
    await seconds(0);
    source.emit('presence');
    await seconds(0);
    assert.deepEqual([beats.length, gets.length, changes.length], [1, 1, 1], String(error.status));
    stop();
  }
});

test('409, 429, 503 and a network failure back off with jitter, honor Retry-After and recover', async () => {
  for (const error of [failure(409, 'Presence.TooManyResources'), failure(429, 'Bff.RateLimited'), failure(503), failure(0, 'Bff.NetworkFailure')]) {
    const { client, beats } = fakeClient([error, error, snapshot()]);
    const { errors, changes, stop } = track(client);
    await seconds(0);
    assert.deepEqual(errors.map(([, stopped]) => stopped), [false]);
    // The first failure waits twice the interval (40 s) at the jitter's middle; the second four times.
    await seconds(39);
    assert.strictEqual(beats.length, 1, `${error.status}: still waiting`);
    await seconds(2);
    assert.strictEqual(beats.length, 2);
    await seconds(78);
    assert.strictEqual(beats.length, 2);
    await seconds(3);
    assert.strictEqual(beats.length, 3);
    assert.strictEqual(changes.length, 1, 'recovered');
    await seconds(21);
    assert.strictEqual(beats.length, 4, 'the regular interval again after a success');
    stop();
  }
  const { client, beats } = fakeClient([failure(429, 'Bff.RateLimited', { retryAfterSeconds: 120 }), snapshot()]);
  const { stop } = track(client);
  await seconds(0);
  await seconds(100);
  assert.strictEqual(beats.length, 1, 'Retry-After 120 outlasts the backoff');
  await seconds(21);
  assert.strictEqual(beats.length, 2);
  stop();
});

test('the backoff is jittered between half and one and a half times its base and capped at five minutes', async () => {
  const waits: number[] = [];
  for (const random of [0, 0.999]) {
    vi.mocked(Math.random).mockReturnValue(random);
    const { client, beats } = fakeClient([failure(503)]);
    const { stop } = track(client);
    await seconds(0);
    const started = Date.now();
    while (beats.length < 2) await seconds(1);
    waits.push(Date.now() - started);
    stop();
  }
  assert.ok(waits[0]! >= 20_000 && waits[0]! <= 21_000, String(waits[0]));
  assert.ok(waits[1]! >= 59_000 && waits[1]! <= 61_000, String(waits[1]));
});

test('an answer that is not a snapshot counts as a failure', async () => {
  const bad = { viewers: 'none', truncated: false, beatIntervalSeconds: 20 } as unknown as PresenceSnapshot;
  const { client, beats } = fakeClient([bad, snapshot()]);
  const { errors, stop } = track(client);
  await seconds(0);
  assert.deepEqual(errors.map(([, stopped]) => stopped), [false]);
  await seconds(41);
  assert.strictEqual(beats.length, 2);
  stop();
});

test('the stream is off by default; with it each event reads the snapshot at most once a second and a hidden page reads nothing', async () => {
  const off = fakeClient();
  const { stop: stopOff } = track(off.client);
  await seconds(0);
  assert.strictEqual(off.gets.length, 0);
  stopOff();

  const sources: Array<ReturnType<typeof fakeSource>> = [];
  const { client, gets } = fakeClient([snapshot()], [snapshot({ viewers: [viewer('u2')] })]);
  const { document, changes, stop } = track(client, {
    stream: true,
    apiBase: '/bff',
    eventSource: (url) => {
      const source = fakeSource();
      source.url = url;
      sources.push(source);
      return source;
    },
  });
  await seconds(0);
  assert.strictEqual(sources[0]!.url, '/bff/presence/order/8812/stream');
  sources[0]!.emit('presence');
  await seconds(0);
  assert.deepEqual(gets.map((call) => call.path), [`/bff/presence/order/8812?clientId=${clientId}`]);
  assert.strictEqual(changes.length, 2, 'the read found another viewer');
  for (let index = 0; index < 5; index++) sources[0]!.emit('presence');
  await seconds(0.5);
  assert.strictEqual(gets.length, 1, 'inside the second');
  await seconds(0.6);
  assert.strictEqual(gets.length, 2, 'five events made one read');
  assert.closeTo(gets[1]!.at - gets[0]!.at, 1_000, 5);
  document.set('hidden');
  sources[0]!.emit('presence');
  await seconds(2);
  assert.strictEqual(gets.length, 2, 'hidden: no read');
  stop();
  assert.ok(sources[0]!.closed, 'stop closes the stream');
});

test('a denied event closes the stream, and beats go on', async () => {
  const source = fakeSource();
  const { client, beats } = fakeClient();
  const { stop } = track(client, { stream: true, eventSource: () => source });
  await seconds(0);
  source.emit('denied');
  assert.ok(source.closed);
  await seconds(21);
  assert.strictEqual(beats.length, 2);
  stop();
});

test('a read that the BFF answers with a 404 stops the helper', async () => {
  const source = fakeSource();
  const { client } = fakeClient([snapshot()], [failure(404, 'Presence.NotFound')]);
  const { errors } = track(client, { stream: true, eventSource: () => source });
  await seconds(0);
  source.emit('presence');
  await seconds(0);
  assert.deepEqual(errors.map(([, stopped]) => stopped), [true]);
  assert.ok(source.closed);
});

test('the client id is minted per call in memory and the options are checked', async () => {
  const minted: string[] = [];
  const { client } = fakeClient();
  const common = { type: 'order', id: '1', onChange: () => undefined, document: fakeDocument(), window: fakeWindow() };
  const first = trackPresence({ ...client, operation: async (path, body) => (minted.push((body as { clientId: string }).clientId), snapshot()) }, common);
  const second = trackPresence({ ...client, operation: async (path, body) => (minted.push((body as { clientId: string }).clientId), snapshot()) }, common);
  await seconds(0);
  first();
  second();
  assert.strictEqual(minted.length, 2);
  assert.match(minted[0]!, /^[0-9a-f-]{36}$/);
  assert.notStrictEqual(minted[0], minted[1]);
  assert.throws(() => trackPresence(client, { ...common, type: 'Order' }), TypeError);
  assert.throws(() => trackPresence(client, { ...common, id: '..' }), TypeError);
  assert.throws(() => trackPresence(client, { ...common, id: 'a/b' }), TypeError);
  assert.throws(() => trackPresence(client, { ...common, clientId: 'short' }), TypeError);
  assert.throws(() => trackPresence(client, { ...common, onChange: undefined as never }), TypeError);
  assert.throws(() => trackPresence({} as never, common), TypeError);
});

test('an id with a colon is encoded in the path', async () => {
  const { client, beats } = fakeClient();
  const { stop } = track(client, { id: 'a:b.c_d' });
  await seconds(0);
  assert.strictEqual(beats[0]!.path, '/presence/order/a%3Ab.c_d/beat');
  stop();
});

test('the write spacing counts from the answer: a state change after a slow first beat is not sent inside the host window', async () => {
  const beats: Array<{ at: number; state: unknown }> = [];
  let answeredAt = 0;
  const client: PresenceClient = {
    async operation(_path, body) {
      beats.push({ at: Date.now(), state: (body as { state: string }).state });
      // The first call reads the state and signs the request before it reaches the host: three seconds.
      if (beats.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        answeredAt = Date.now();
      }
      return snapshot();
    },
    get: (async () => snapshot()) as PresenceClient['get'],
    keepalive: () => true,
  };
  let unsaved = false;
  const { stop } = track(client, { editing: () => unsaved });
  await seconds(3.5);
  unsaved = true;
  await seconds(5);
  assert.strictEqual(beats.length, 1, 'counted from the send (5 seconds), the beat would have gone out here and been dropped by the host');
  await seconds(1.5);
  assert.strictEqual(beats.length, 2);
  assert.ok(beats[1]!.at - answeredAt >= 6_000, `${beats[1]!.at - answeredAt} ms after the answer`);
  stop();
});

test('minimumWriteMs and beatIntervalMs are checked', () => {
  const { client } = fakeClient();
  const common = { type: 'order', id: '1', onChange: () => undefined, document: fakeDocument(), window: fakeWindow() };
  for (const minimumWriteMs of [999, 60_001, Number.NaN, Number.POSITIVE_INFINITY, '5000' as never]) assert.throws(() => trackPresence(client, { ...common, minimumWriteMs }), TypeError, /minimumWriteMs/);
  for (const beatIntervalMs of [0, 999, 600_001, Number.NaN, '20000' as never]) assert.throws(() => trackPresence(client, { ...common, beatIntervalMs }), TypeError, /beatIntervalMs/);
  const stop = trackPresence(client, { ...common, minimumWriteMs: 1_000, beatIntervalMs: 1_000 });
  stop();
});

test('a page in the back-forward cache holds no stream; it opens one again on its return, unless the BFF denied it', async () => {
  const sources: Array<ReturnType<typeof fakeSource>> = [];
  const { client } = fakeClient();
  const { window, stop } = track(client, { stream: true, eventSource: () => (sources.push(fakeSource()), sources.at(-1)!) });
  await seconds(0);
  window.fire('pagehide');
  assert.ok(sources[0]!.closed);
  window.fire('pageshow', true);
  assert.strictEqual(sources.length, 2);
  sources[1]!.emit('denied');
  window.fire('pagehide');
  window.fire('pageshow', true);
  assert.strictEqual(sources.length, 2, 'a denied stream stays closed');
  stop();
});

test('a failed read tells the product and leaves the beats at their pace', async () => {
  const { client, beats } = fakeClient([snapshot()], [failure(503)]);
  const source = fakeSource();
  const { errors, stop } = track(client, { stream: true, eventSource: () => source });
  await seconds(0);
  source.emit('presence');
  await seconds(0);
  assert.deepEqual(errors.map(([, stopped]) => stopped), [false]);
  await seconds(20.5);
  assert.strictEqual(beats.length, 2, 'no backoff from a read');
  stop();
});

test('a read that a newer beat answer overtook is dropped', async () => {
  const changes: PresenceSnapshot[] = [];
  const client: PresenceClient = {
    operation: async () => snapshot(),
    get: (async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_000));
      return snapshot({ viewers: [viewer('stale')] });
    }) as PresenceClient['get'],
    keepalive: () => true,
  };
  const source = fakeSource();
  const { stop } = track(client, { stream: true, eventSource: () => source, onChange: (value) => changes.push(value) });
  await seconds(19);
  source.emit('presence');
  await seconds(5);
  assert.deepEqual(changes.map((value) => value.viewers.length), [0], 'the beat at 20 seconds answered while the read was out');
  stop();
});
