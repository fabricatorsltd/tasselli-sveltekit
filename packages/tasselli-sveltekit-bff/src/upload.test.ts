import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { proofHeader } from './elevation.ts';
import { forwardUpload, withUpload, type UploadedBody } from './files.ts';
import { createBff } from './index.ts';
import { uploadBudget } from '../../tasselli-bff/src/internal/upload-budget.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  memoryContextStore,
  requestEvent,
  tasselliAuthenticationState,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliLoginSignedIn,
  tasselliSessionContext,
  tasselliSessionErrorResponse,
  tasselliSessionGrant,
  tasselliSessionInfo,
  tasselliSessionResponse,
  tasselliSuccessResponse,
  tasselliTestUserId,
  type FakeResponder,
} from './testing.ts';
import { AppError, createTransport, type RouteMatcher, type TransportOptions } from './transport.ts';

const MiB = 1_048_576;
const key = 'upload-key-0000000001';
const contextCookie = '__Host-app-context';
const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }),
  { sealedContext: true },
);
const form = 'multipart/form-data; boundary=----Form7MA4YWxk';
const routes: RouteMatcher[] = [
  { method: 'POST', path: /^\/documents$/, idempotent: true, timeoutMs: 20_000, upload: { types: ['multipart/form-data', 'image/png'], maxBytes: 10 * MiB } },
  { method: 'PUT', path: /^\/documents\/[0-9]+$/, upload: { types: ['image/png'], maxBytes: 1_000 } },
  { method: 'POST', path: /^\/webhooks\/acme$/, upload: { types: ['application/json'], maxBytes: 262_144 } },
  { method: 'POST', path: /^\/notes$/ },
];

// ---------------------------------------------------------------------------------------------------------------------
// A clock the test moves, and bodies it feeds

const real = { now: Date.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout };
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}
function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((done) => (resolve = done)), resolve };
}
const turn = () => new Promise<void>((resolve) => void real.set.call(globalThis, resolve, 0));
// A turn without a timer, where the runtime has one: a timer of 0 ms takes about 15 ms on Windows.
const immediate = (globalThis as { setImmediate?: (run: () => void) => unknown }).setImmediate;
const quickTurn = immediate ? () => new Promise<void>((resolve) => void immediate(resolve)) : turn;
async function until(check: () => unknown) {
  for (let turns = 0; turns < 2_000 && !check(); turns++) await turn();
  assert.isOk(check(), check.toString());
}
afterEach(() => {
  Date.now = real.now;
  globalThis.setTimeout = real.set;
  globalThis.clearTimeout = real.clear;
});

function fakeClock() {
  let now = real.now.call(Date);
  let next = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  Date.now = () => now;
  globalThis.setTimeout = ((run: () => void, ms = 0) => {
    timers.set(next, { at: now + ms, run });
    return next++;
  }) as never;
  globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as never;
  return {
    async advance(ms: number, pause = turn) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
        for (let turns = 0; turns < 5; turns++) await pause();
      }
      now = end;
    },
    /** What Workers do with a request that ended: none of its timers runs any more. */
    dropRequests: () => timers.clear(),
  };
}

function fed(type?: 'bytes') {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const state = { cancelled: false };
  const stream = new ReadableStream<Uint8Array>({ ...(type ? { type } : {}), start: (given: unknown) => void (controller = given as typeof controller), cancel: () => void (state.cancelled = true) } as UnderlyingDefaultSource<Uint8Array>);
  return { stream, state, send: (...chunks: Uint8Array[]) => chunks.forEach((chunk) => controller.enqueue(chunk)), close: () => controller.close(), fail: (error: unknown) => controller.error(error) };
}

function randomBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let from = 0; from < size; from += 65_536) crypto.getRandomValues(bytes.subarray(from, Math.min(size, from + 65_536)));
  return bytes;
}
const same = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index]);

async function rejected(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, AppError);
    return error as AppError;
  }
  assert.fail('expected a rejection');
}
const failure = async (promise: Promise<unknown>) => {
  const { status, code } = await rejected(promise);
  return [status, code];
};

interface FileInit {
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  cookies?: Record<string, string>;
}
type Body = ReadableStream<Uint8Array> | Uint8Array<ArrayBuffer>;

/** The event of a request that brings a file. Bytes given whole declare their length, a stream does not. */
function fileEvent(body: Body | null, { method = 'POST', headers = {}, signal, cookies }: FileInit = {}): ReturnType<typeof requestEvent> {
  const event = requestEvent({ url: 'https://app.example/api/documents', method, cookies });
  const all = { 'content-type': form, ...(body instanceof Uint8Array ? { 'content-length': String(body.length) } : {}), ...headers };
  const stream = body instanceof Uint8Array ? new Response(body).body : body;
  const request = new Request(event.url, { method, headers: all, body: stream, ...(stream ? { duplex: 'half' } : {}), ...(signal ? { signal } : {}) } as RequestInit);
  return Object.assign(event, { request });
}

// ---------------------------------------------------------------------------------------------------------------------
// Without a session

function setup(respond: FakeResponder = () => tasselliSuccessResponse({}), extra: Partial<TransportOptions> = {}) {
  const fake = fakeSend(respond);
  const transport = createTransport({ config, send: fake.send, routes, ...extra });
  const forward = (event: RequestEvent, path = '/documents') => forwardUpload(transport, event, path, (file) => transport.upstream(event, path, { method: 'POST', ...file }));
  return { transport, calls: fake.calls, forward };
}

test('an upload route that cannot work is refused at creation', () => {
  const create = (upload: unknown, route: Partial<RouteMatcher> = {}, extra: Partial<TransportOptions> = {}) => () =>
    createTransport({ config, routes: [{ method: 'POST', path: /^\/x$/, ...route, upload: upload as never }], ...extra });
  const good = { types: ['image/png'], maxBytes: 10 * MiB };
  create(good)();
  for (const types of [undefined, [], 'image/png', ['image/*'], ['*/*'], ['image'], ['image/png; q=1'], ['image/png, text/html'], [1]]) assert.throws(create({ ...good, types }), TypeError, /media types/, JSON.stringify(types));
  for (const maxBytes of [undefined, 0, 1.5, '10', Infinity, 10 * MiB + 1]) assert.throws(create({ ...good, maxBytes }), TypeError, /maxBytes/, String(maxBytes));
  for (const upload of [null, true, 'image/png']) assert.throws(create(upload), TypeError);
  assert.throws(create(good, { method: 'GET' }), TypeError, /cannot be a GET/);
  assert.throws(create(good, { confirmable: true }), TypeError, /confirmable/);
  assert.throws(create(good, { bodyless: true }), TypeError, /bodyless/);

  assert.throws(create({ ...good, maxBytes: 100 }, {}, { uploadBudgetBytes: 599 }), TypeError, /does not fit/);
  create({ ...good, maxBytes: 100 }, {}, { uploadBudgetBytes: 600 })();
  for (const uploadBudgetBytes of [0, -1, 1.5, NaN, Infinity, '64']) assert.throws(create(good, {}, { uploadBudgetBytes: uploadBudgetBytes as never }), TypeError, /uploadBudgetBytes/);
  assert.throws(() => createBff({ config, store: memoryContextStore(), routes, uploadBudgetBytes: 1_000 }), TypeError, /does not fit/, 'createBff passes it on');
  createTransport({ config, routes: [{ method: 'POST', path: /^\/x$/ }], uploadBudgetBytes: 1 });
});

test('the bytes arrive unchanged, with the type as it came, however they are cut', async () => {
  const { calls, forward } = setup();
  const cut = (bytes: Uint8Array, size: number, type?: 'bytes') => {
    const body = fed(type);
    for (let from = 0; from < bytes.length; from += size) body.send(bytes.slice(from, from + size));
    body.close();
    return body.stream;
  };
  for (const size of [1, 65_535, 65_536, 65_537, 131_072, 700_001]) {
    const bytes = randomBytes(size);
    for (const type of [undefined, 'bytes'] as const) {
      for (const headers of [{}, { 'content-length': String(size) }] as Record<string, string>[]) {
        await forward(fileEvent(cut(bytes, 40_000, type), { headers }));
        const call = calls.pop()!;
        assert.isTrue(same(new Uint8Array(await call.arrayBuffer()), bytes), `${size} ${type} ${JSON.stringify(headers)}`);
        assert.strictEqual(call.headers.get('content-type'), form);
      }
    }
  }
  const small = randomBytes(66_000);
  for (const type of [undefined, 'bytes'] as const) {
    const body = fed(type);
    body.send(small.slice(0, 65_000));
    for (let from = 65_000; from < small.length; from++) body.send(small.slice(from, from + 1));
    body.close();
    await forward(fileEvent(body.stream));
    assert.isTrue(same(new Uint8Array(await calls.pop()!.arrayBuffer()), small), `one byte at a time, ${type}`);
  }
  await forward(fileEvent(null, { headers: { 'content-length': '0' } }));
  assert.strictEqual((await calls.pop()!.arrayBuffer()).byteLength, 0);
});

test('a signed body is never decoded: a byte order mark and bytes that are no text stay', async () => {
  const { calls, forward } = setup();
  const signed = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":"'), 0xff, 0xfe, 0x22, 0x7d]);
  await forward(fileEvent(signed, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } }), '/webhooks/acme');
  assert.deepEqual([...new Uint8Array(await calls[0]!.arrayBuffer())], [...signed]);
  assert.strictEqual(calls[0]!.headers.get('content-type'), 'Application/JSON; charset=utf-8');
});

test('a type or an encoding the route does not take is 415, before a byte is read', async () => {
  const { calls, forward } = setup();
  for (const headers of [{ 'content-type': 'text/html' }, { 'content-type': '' }, { 'content-type': 'image/png, text/html' }, { 'content-type': 'image/*' }, { 'content-encoding': 'gzip' }, { 'content-encoding': 'identity' }] as Record<string, string>[]) {
    const event = fileEvent(randomBytes(10), { headers });
    assert.deepEqual(await failure(forward(event)), [415, 'Bff.UnsupportedMediaType'], JSON.stringify(headers));
    assert.isFalse(event.request.bodyUsed);
  }
  assert.strictEqual(calls.length, 0);
});

test('a body over the limit is 413, one that is not what it declared is 400, and nothing is sent', async () => {
  const { calls, forward } = setup();
  const json = { 'content-type': 'application/json' };
  const declared = fileEvent(randomBytes(262_145), { headers: json });
  assert.deepEqual(await failure(forward(declared, '/webhooks/acme')), [413, 'Bff.InputTooLarge']);
  assert.isFalse(declared.request.bodyUsed);
  for (const type of [undefined, 'bytes'] as const) {
    const endless = fed(type);
    endless.send(randomBytes(262_144), randomBytes(1));
    assert.deepEqual(await failure(forward(fileEvent(endless.stream, { headers: json }), '/webhooks/acme')), [413, 'Bff.InputTooLarge']);
    assert.isFalse(endless.state.cancelled, 'a cancelled body closes the connection on Node, and the answer is lost');

    const exact = fed(type);
    exact.send(randomBytes(262_144));
    exact.close();
    await forward(fileEvent(exact.stream, { headers: json }), '/webhooks/acme');
    assert.strictEqual((await calls.pop()!.arrayBuffer()).byteLength, 262_144);

    for (const length of ['9', '11']) {
      const wrong = fed(type);
      wrong.send(randomBytes(10));
      if (length === '11') wrong.close();
      assert.deepEqual(await failure(forward(fileEvent(wrong.stream, { headers: { ...json, 'content-length': length } }), '/webhooks/acme')), [400, 'Bff.BodyIncomplete'], length);
    }
  }
  assert.strictEqual(calls.length, 0);
});

test('a body that breaks off, or whose browser leaves, is 400 and nothing is sent', async () => {
  const { calls, forward } = setup();
  for (const type of [undefined, 'bytes'] as const) {
    const broken = fed(type);
    broken.send(randomBytes(100));
    const answer = failure(forward(fileEvent(broken.stream)));
    broken.fail(new Error('socket hang up'));
    assert.deepEqual(await answer, [400, 'Bff.BodyIncomplete']);
  }
  const browser = new AbortController();
  const answer = failure(forward(fileEvent(fed().stream, { signal: browser.signal })));
  browser.abort();
  assert.deepEqual(await answer, [400, 'Bff.BodyIncomplete']);
  assert.deepEqual(await failure(forward(fileEvent(fed().stream, { signal: AbortSignal.abort() }))), [400, 'Bff.BodyIncomplete'], 'it left before the read');
  assert.strictEqual(calls.length, 0);
});

test('Retry-After is the end of the first file in the way, and at most 300 seconds', () => {
  fakeClock();
  const shared = uploadBudget(60, 10);
  shared.reserve('a', 5, 50_000);
  shared.reserve('a', 5, 20_000);
  shared.reserve('b', 10, 10_000);
  const refusal = (owner: string, budget = shared) => {
    try {
      budget.reserve(owner, 1, 1);
    } catch (error) {
      return [(error as AppError).status, (error as AppError).retryAfterSeconds];
    }
    return undefined;
  };
  assert.deepEqual(refusal('a'), [429, 20], 'the own ones, when the share is full');
  assert.deepEqual(refusal('c'), [503, 10], 'all of them, when the whole is');
  const long = uploadBudget(60, 10);
  long.reserve('a', 10, 900_000);
  assert.deepEqual(refusal('a', long), [429, 300]);
});

test('reading ends after 30 seconds without a byte, and after 5 minutes in all', async () => {
  const { calls, forward } = setup();
  const clock = fakeClock();
  const silent = fed();
  let ended: unknown;
  const first = failure(forward(fileEvent(silent.stream, { headers: { 'content-length': '1000' } }))).then((value) => (ended = value));
  silent.send(randomBytes(10));
  await turn();
  await clock.advance(29_000);
  silent.send(randomBytes(10));
  await turn();
  await clock.advance(29_000);
  assert.isUndefined(ended, 'each byte starts the time again');
  await clock.advance(1_000);
  assert.deepEqual(await first, [400, 'Bff.BodyIncomplete']);

  const slow = fed();
  ended = undefined;
  const second = failure(forward(fileEvent(slow.stream, { headers: { 'content-length': '1000' } }))).then((value) => (ended = value));
  for (let seconds = 0; seconds < 280; seconds += 20) {
    slow.send(randomBytes(10));
    await turn();
    await clock.advance(20_000);
  }
  slow.send(randomBytes(10));
  await turn();
  await clock.advance(19_000);
  assert.isUndefined(ended);
  await clock.advance(1_000);
  assert.deepEqual(await second, [400, 'Bff.BodyIncomplete']);
  assert.strictEqual(calls.length, 0);
});

test('a file that falls far behind the speed the 5 minutes need ends early, and a slow phone goes on', async () => {
  const { calls, forward } = setup();
  const clock = fakeClock();
  // One chunk each second, at `rate` bytes a second for a file of `size`: how many seconds it is read, and what it gets.
  const readFor = async (size: number, rate: (second: number) => number, declared = true) => {
    const body = fed();
    let answer: unknown;
    const upload = forward(fileEvent(body.stream, { headers: declared ? { 'content-length': String(size) } : {} })).then(
      () => (answer = 'sent'),
      ({ status, code }: AppError) => (answer = [status, code]),
    );
    const chunk = new Uint8Array(size);
    let sent = 0;
    let seconds = 0;
    // The clock stands still while the session opens and once the whole file is there.
    await until(() => body.stream.locked);
    for (; answer === undefined && sent < size; seconds++) {
      const next = Math.min(size, sent + rate(seconds));
      if (next > sent) body.send(chunk.slice(sent, next));
      if (next === size) body.close();
      sent = next;
      await quickTurn();
      if (answer === undefined && sent < size) await clock.advance(1_000, quickTurn);
    }
    await upload;
    return [answer, seconds];
  };
  const incomplete = [400, 'Bff.BodyIncomplete'];
  assert.deepEqual(await readFor(10 * MiB, () => 1), [incomplete, 30], 'a few bytes at a time');
  assert.deepEqual(await readFor(10 * MiB, () => 1, false), [incomplete, 30], 'without a length it counts as the largest file');
  const [answer, seconds] = await readFor(10 * MiB, () => 7_000);
  assert.deepEqual(answer, incomplete, '56 kbit/s');
  assert.isBelow(seconds as number, 60);
  assert.strictEqual((await readFor(10 * MiB, (second) => (second < 120 ? 9_500 : 90_000)))[0], 'sent', 'two minutes at 76 kbit/s, then a better network');
  assert.strictEqual((await readFor(MiB, () => 4_000))[0], 'sent', '32 kbit/s for a file of 1 MiB');
  assert.strictEqual((await readFor(50_000, () => 200))[0], 'sent', 'a small file at any speed that ends in time');
  assert.strictEqual(calls.length, 3);
});

test('bytes go only to a route with upload, which checks them again before the send', async () => {
  const { transport, calls } = setup();
  const send = (path: string, method: 'POST' | 'PUT', change: Partial<UploadedBody> = {}, size = 1_001) => {
    const event = fileEvent(randomBytes(size), { headers: { 'content-type': 'image/png' } });
    return forwardUpload(transport, event, '/documents', (file) => transport.upstream(event, path, { method, ...file, ...change }));
  };
  assert.deepEqual(await failure(send('/notes', 'POST')), [503, 'Bff.InvalidConfiguration']);
  assert.deepEqual(await failure(send('/documents/1', 'PUT')), [413, 'Bff.InputTooLarge']);
  assert.deepEqual(await failure(send('/documents/1', 'PUT', { contentType: 'text/html' }, 10)), [415, 'Bff.UnsupportedMediaType']);
  assert.deepEqual(await failure(send('/documents', 'POST', { rawBody: randomBytes(3) as never })), [503, 'Bff.InvalidConfiguration']);
  assert.strictEqual(calls.length, 0);
  await send('/documents/1', 'PUT', {}, 1_000);
  await transport.upstream(requestEvent(), '/notes', { method: 'POST', rawBody: 'a=1', contentType: 'text/plain' });
  assert.deepEqual(await Promise.all(calls.map(async (call) => [call.headers.get('content-type'), (await call.arrayBuffer()).byteLength])), [['image/png', 1_000], ['text/plain', 3]]);
});

test('forwardUpload refuses a route without upload and a transport without a budget, and names another method', async () => {
  const { transport, calls, forward } = setup();
  assert.deepEqual(await failure(forward(fileEvent(randomBytes(1)), '/notes')), [503, 'Bff.InvalidConfiguration']);
  assert.deepEqual(await failure(forward(fileEvent(randomBytes(1)), '/nothing')), [404, 'Bff.RouteRejected']);
  assert.deepEqual(await failure(forwardUpload({ upstream: transport.upstream }, fileEvent(randomBytes(1)), '/documents', async () => null)), [503, 'Bff.InvalidConfiguration']);
  const event = fileEvent(randomBytes(5), { headers: { 'content-type': 'image/png', 'idempotency-key': key } });
  await forwardUpload(transport, event, '/documents/1', (file) => {
    assert.isUndefined(file.idempotencyKey, 'the route would not send it');
    return transport.upstream(event, '/documents/1', { method: 'PUT', ...file });
  }, { method: 'PUT' });
  assert.deepEqual(calls.map((call) => call.method), ['PUT']);
});

test('the key of an idempotent route goes on; without a session it may be missing, but not malformed', async () => {
  const { calls, forward } = setup();
  await forward(fileEvent(randomBytes(1), { headers: { 'idempotency-key': key } }));
  await forward(fileEvent(randomBytes(1)));
  assert.deepEqual(calls.map((call) => call.headers.get('idempotency-key')), [key, null]);
  assert.deepEqual(await failure(forward(fileEvent(randomBytes(1), { headers: { 'idempotency-key': 'short' } }))), [400, 'Bff.InvalidRequest']);
});

test('the file is there for the action only', async () => {
  const { transport, calls } = setup();
  const event = fileEvent(randomBytes(9));
  const file = await forwardUpload(transport, event, '/documents', async (given) => {
    assert.deepEqual([given.rawBody.size, given.rawBody.blob().size], [9, 9]);
    return given;
  });
  assert.throws(() => file.rawBody.blob(), AppError);
  assert.deepEqual(await failure(transport.upstream(event, '/documents', { method: 'POST', ...file })), [503, 'Bff.BackendUnavailable']);
  assert.strictEqual(calls.length, 0);
});

// ---------------------------------------------------------------------------------------------------------------------
// The budget

test('all calls without a session share half of the budget, and get it back after each outcome', async () => {
  const clock = fakeClock();
  let answer: () => Response = () => tasselliSuccessResponse({});
  const { transport, forward } = setup(() => answer(), { uploadBudgetBytes: 62_914_560 });
  const open = fed();
  const holding = forward(fileEvent(open.stream));
  const refused = await rejected(forward(fileEvent(randomBytes(1))));
  assert.deepEqual([refused.status, refused.code, refused.retryAfterSeconds], [429, 'Bff.RateLimited', 40]);
  await clock.advance(15_500);
  assert.strictEqual((await rejected(forward(fileEvent(randomBytes(1))))).retryAfterSeconds, 25);
  open.send(randomBytes(1));
  await turn();
  assert.strictEqual((await rejected(forward(fileEvent(randomBytes(1))))).retryAfterSeconds, 40, 'it ends 40 seconds after the last bytes');
  open.close();
  await holding;
  await forward(fileEvent(randomBytes(1)));

  // The largest file fits only when nothing is left behind.
  const free = async (label: string) => {
    let running = false;
    await forwardUpload(transport, fileEvent(fed0()), '/documents', async () => void (running = true));
    assert.isTrue(running, label);
  };
  const fed0 = () => {
    const body = fed();
    body.close();
    return body.stream;
  };
  await free('a success');
  answer = () => tasselliErrorResponse('Documents.Refused', { status: 422 });
  assert.deepEqual(await failure(forward(fileEvent(randomBytes(1)))), [422, 'Documents.Refused']);
  await free('a refusal of the backend');
  const thrown = await forwardUpload(transport, fileEvent(randomBytes(1)), '/documents', () => Promise.reject(new RangeError('boom'))).catch((error: unknown) => error);
  assert.instanceOf(thrown, RangeError);
  await free('an action that throws');
  const broken = fed();
  const incomplete = failure(forward(fileEvent(broken.stream)));
  broken.fail(new Error('gone'));
  assert.deepEqual(await incomplete, [400, 'Bff.BodyIncomplete']);
  await free('a body that broke off');
  const long = fed();
  long.send(randomBytes(10 * MiB), randomBytes(1));
  assert.deepEqual(await failure(forward(fileEvent(long.stream))), [413, 'Bff.InputTooLarge']);
  await free('a body that was too long');
});

test('an action without a backend call for 10 seconds loses the file, and each call gives it the time of that call', async () => {
  const clock = fakeClock();
  const { transport, calls } = setup();
  const gates = [deferred(), deferred(), deferred()];
  let file!: UploadedBody;
  let step = 0;
  const held = () => {
    try {
      return file.rawBody.blob().size;
    } catch {
      return 'gone';
    }
  };
  const idle = deferred();
  const idling = forwardUpload(transport, fileEvent(randomBytes(10)), '/documents', async (given) => {
    file = given;
    await idle.promise;
  });
  await until(() => file);
  await clock.advance(9_999);
  assert.strictEqual(held(), 10);
  await clock.advance(1);
  assert.strictEqual(held(), 'gone');
  idle.resolve();
  await idling;

  const event = fileEvent(randomBytes(10));
  const action = forwardUpload(transport, event, '/documents', async (given) => {
    file = given;
    step = 1;
    await gates[0]!.promise;
    // The event of a call may be a copy; its request is the browser's.
    await transport.upstream({ ...event } as RequestEvent, '/notes', { method: 'POST', body: {} });
    step = 2;
    await gates[1]!.promise;
    return transport.upstream(event, '/documents', { method: 'POST', ...file });
  });
  await until(() => step === 1);
  await clock.advance(9_999);
  assert.strictEqual(held(), 10);
  gates[0]!.resolve();
  await until(() => step === 2);
  // 30 seconds of the transport and 10 more.
  await clock.advance(39_999);
  assert.strictEqual(held(), 10);
  await clock.advance(1);
  assert.strictEqual(held(), 'gone');
  await forwardUpload(transport, fileEvent(randomBytes(1)), '/documents', async () => null);
  gates[1]!.resolve();
  assert.deepEqual(await failure(action), [503, 'Bff.BackendUnavailable']);
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), ['/notes']);
});

test('a file whose part of the budget lapsed is not sent, though no timer ran yet', async () => {
  const clock = fakeClock();
  const { transport, calls } = setup();
  const gate = deferred();
  let runs = false;
  const event = fileEvent(randomBytes(10));
  const action = failure(forwardUpload(transport, event, '/documents', async (file) => {
    runs = true;
    await gate.promise;
    return transport.upstream(event, '/documents', { method: 'POST', ...file });
  }));
  await until(() => runs);
  clock.dropRequests();
  await clock.advance(10_000);
  gate.resolve();
  assert.deepEqual(await action, [503, 'Bff.BackendUnavailable']);
  assert.strictEqual(calls.length, 0);
});

test('a backend that never answers ends the send at the time limit of the route, and the next file passes', async () => {
  const clock = fakeClock();
  const signals: AbortSignal[] = [];
  let silent = true;
  const { forward } = setup(undefined, {
    send: () => ({
      origin: 'https://api.example',
      fetch: async (_input, init) => {
        signals.push(init!.signal!);
        return silent ? new Promise<Response>(() => undefined) : tasselliSuccessResponse({});
      },
    }),
  });
  let ended: unknown;
  const upload = failure(forward(fileEvent(randomBytes(10)))).then((value) => (ended = value));
  await until(() => signals.length);
  await clock.advance(19_999);
  assert.isUndefined(ended);
  await clock.advance(1);
  assert.deepEqual(await upload, [503, 'Bff.BackendUnavailable']);
  assert.isTrue(signals[0]!.aborted);
  silent = false;
  const largest = fed();
  largest.close();
  assert.strictEqual((await forward(fileEvent(largest.stream))).status, 200);
});

test('a short call beside a long one does not shorten its time', async () => {
  const clock = fakeClock();
  const answers = new Map<string, Deferred<Response>>();
  const { transport } = setup((request) => {
    const answer = deferred<Response>();
    answers.set(new URL(request.url).pathname, answer);
    return answer.promise;
  }, { timeoutMs: 1_000 });
  let file!: UploadedBody;
  const event = fileEvent(randomBytes(10));
  const action = forwardUpload(transport, event, '/documents', async (given) => {
    file = given;
    const long = transport.upstream(event, '/documents', { method: 'POST', ...file });
    await transport.upstream(event, '/notes', { method: 'POST', body: {} });
    return long;
  });
  await until(() => answers.size === 2);
  answers.get('/notes')!.resolve(tasselliSuccessResponse({}));
  for (let turns = 0; turns < 5; turns++) await turn();
  await clock.advance(19_000);
  assert.strictEqual(file.rawBody.blob().size, 10);
  answers.get('/documents')!.resolve(tasselliSuccessResponse({}));
  await action;
});

// ---------------------------------------------------------------------------------------------------------------------
// With a session

const otherUser = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

async function browsers(respond: (request: Request, path: string) => Response | Promise<Response> | undefined = () => undefined, extra: Partial<Parameters<typeof createBff>[0]> = {}) {
  let user = tasselliTestUserId;
  let grants = 0;
  const fake = fakeSend(async (request) => {
    const path = new URL(request.url).pathname;
    const answer = await respond(request, path);
    if (answer) return answer;
    if (path === '/auth/session/browser/context') return tasselliSessionResponse(tasselliSessionContext({ csrfToken: `csrf-${++grants}` }), { cookies: tasselliGrantCookies().slice(2) });
    if (path === '/auth/identity/login/browser/password') return tasselliSuccessResponse(tasselliLoginSignedIn({ session: { userId: user } }), { headers: tasselliGrantCookies().map((line) => ['set-cookie', line]) as [string, string][] });
    if (path === '/auth/session/browser/refresh') return tasselliSessionResponse(tasselliSessionGrant({ session: { userId: user }, csrfToken: `csrf-${++grants}` }), { cookies: tasselliGrantCookies({ client: /client=([^;]+)/.exec(request.headers.get('cookie') ?? '')![1]! }) });
    if (path === '/auth/identity/state') return tasselliSuccessResponse(tasselliAuthenticationState({ userId: user }));
    if (path === '/auth/session/browser/logout') return tasselliSessionResponse(null);
    return tasselliSuccessResponse({ id: 1 });
  });
  const bff = createBff({ config, store: memoryContextStore(), send: fake.send, routes, ...extra });
  const paths = () => fake.calls.map((call) => new URL(call.url).pathname);

  async function open(cookies: Record<string, string> = {}) {
    const event = requestEvent({ url: 'https://app.example/api/state', cookies });
    let csrf = '';
    await bff.layer.withContext(event, async (context) => void (csrf = await bff.layer.csrfToken(event, context)));
    return { cookies: { [contextCookie]: event.cookies.get(contextCookie)! }, csrf };
  }
  type Browser = Awaited<ReturnType<typeof open>>;
  /** Signs in as `person` in a browser, and answers the browser with its new cookie. */
  async function signIn(browser: Browser, person = tasselliTestUserId) {
    user = person;
    const event = requestEvent({
      url: 'https://app.example/api/login/password',
      method: 'POST',
      cookies: browser.cookies,
      headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': browser.csrf, 'x-app-request-id': crypto.randomUUID().replaceAll('-', '') },
      body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
    });
    const answer = await bff.operation('/login/password')(event);
    assert.strictEqual(answer.status, 200, await answer.clone().text());
    return open({ [contextCookie]: event.cookies.get(contextCookie)! });
  }
  const person = async (id = tasselliTestUserId) => signIn(await open(), id);
  const headersOf = (browser: Browser) => ({ origin: 'https://app.example', 'x-app-csrf': browser.csrf, 'idempotency-key': key });
  const event = (browser: Browser, body: Body, init: FileInit = {}) => fileEvent(body, { ...init, cookies: browser.cookies, headers: { ...headersOf(browser), ...init.headers } });
  const send = (given: RequestEvent) => withUpload(bff, given, '/documents', (context, file) => bff.session.authenticatedUpstream(given, context, '/documents', { method: 'POST', ...file }));
  /** Another request of the browser. */
  const other = <T>(browser: Browser, action: (event: RequestEvent, context: Parameters<Parameters<typeof bff.layer.withContext>[1]>[0]) => Promise<T>, method = 'POST') => {
    const request = requestEvent({ url: 'https://app.example/api/other', method, cookies: browser.cookies });
    return bff.layer.withContext(request, (context) => action(request, context));
  };
  return { bff, calls: fake.calls, paths, person, open, signIn, event, send, other };
}
const sentDocuments = (paths: string[]) => paths.filter((path) => path === '/documents').length;

test('withUpload sends the file with the session, the key and the type, and does not hold the lock while it reads', async () => {
  const { calls, person, event, send, other } = await browsers();
  const browser = await person();
  const bytes = randomBytes(200_000);
  const body = fed();
  const given = event(browser, body.stream);
  const answer = send(given);
  body.send(bytes.slice(0, 100_000));
  await until(() => given.request.bodyUsed || given.request.body!.locked);
  let wrote = false;
  await other(browser, async () => void (wrote = true));
  assert.isTrue(wrote, 'another write of the browser passes');
  body.send(bytes.slice(100_000));
  body.close();
  assert.strictEqual((await answer).status, 200);
  const call = calls.at(-1)!;
  assert.isTrue(same(new Uint8Array(await call.arrayBuffer()), bytes));
  assert.deepEqual([call.headers.get('idempotency-key'), call.headers.get('content-type')], [key, form]);
  assert.match(call.headers.get('cookie') ?? '', /access=/);
  assert.isNotNull(call.headers.get('x-session-csrf'));
});

test('withUpload refuses before the read: CSRF, no session, the route, a missing and a malformed key', async () => {
  const { bff, calls, person, open, event, send } = await browsers();
  const [stranger, browser] = [await open(), await person()];
  const before = calls.length;
  const unread = async (given: ReturnType<typeof requestEvent>, expected: [number, string], call = send) => {
    assert.deepEqual(await failure(call(given)), expected);
    assert.isFalse(given.request.bodyUsed || given.request.body!.locked, expected[1]);
  };
  await unread(event(browser, randomBytes(1), { headers: { 'x-app-csrf': 'x'.repeat(43) } }), [403, 'Bff.CsrfRejected']);
  await unread(event(browser, randomBytes(1), { headers: { origin: 'https://evil.example' } }), [403, 'Bff.CsrfRejected']);
  await unread(event(stranger, randomBytes(1)), [401, 'Bff.SignInRequired']);
  await unread(event(browser, randomBytes(1), { headers: { 'content-type': 'text/html' } }), [415, 'Bff.UnsupportedMediaType']);
  await unread(event(browser, randomBytes(1), { headers: { 'content-length': String(10 * MiB + 1) } }), [413, 'Bff.InputTooLarge']);
  await unread(event(browser, randomBytes(1), { headers: { 'idempotency-key': 'short' } }), [400, 'Bff.InvalidRequest']);
  const keyless = event(browser, randomBytes(1));
  keyless.request.headers.delete('idempotency-key');
  await unread(keyless, [400, 'Bff.InvalidRequest']);
  await unread(event(browser, randomBytes(1)), [503, 'Bff.InvalidConfiguration'], (given) => withUpload(bff, given, '/notes', async () => null as never));
  assert.strictEqual(calls.length, before);
});

test('a session that ended or changed during the read is 409, and the backend gets no call for the file', async () => {
  const changes: Record<string, (kit: Awaited<ReturnType<typeof browsers>>, browser: Awaited<ReturnType<Awaited<ReturnType<typeof browsers>>['person']>>) => Promise<unknown>> = {
    'a sign-out': (kit, browser) => kit.other(browser, (event, context) => kit.bff.session.signOut(event, context)),
    'an expiry': (kit, browser) => kit.other(browser, (event, context) => kit.bff.session.renew!(event, context).then(() => assert.fail('the refresh is refused'), () => undefined)),
    'the sign-in of another person': (kit, browser) => kit.signIn(browser, otherUser),
    'a new sign-in of the same person': (kit, browser) => kit.signIn(browser),
  };
  for (const [label, change] of Object.entries(changes)) {
    const kit = await browsers((_request, path) => (label === 'an expiry' && path === '/auth/session/browser/refresh' ? tasselliSessionErrorResponse('Authentication.InvalidSession') : undefined));
    const browser = await kit.person();
    const body = fed();
    const given = kit.event(browser, body.stream);
    const answer = failure(kit.send(given));
    await until(() => given.request.body!.locked);
    await change(kit, browser);
    const before = kit.calls.length;
    body.send(randomBytes(10));
    body.close();
    assert.deepEqual(await answer, [409, 'Bff.BindingChanged'], label);
    assert.strictEqual(kit.calls.length, before, label);
    assert.deepEqual(given.cookieWrites, [], `${label}: the cookie of a new session stays`);
  }
});

// A strategy whose context stays under the same id, so that each comparison is seen alone.
test('the comparison looks at the credential, the binding and the person, each on its own', async () => {
  const kit = await browsers();
  for (const [label, change] of Object.entries({
    credential: (context) => void (context.cookies = Object.fromEntries(Object.entries(context.cookies).filter(([name]) => name.endsWith('client')))),
    binding: (context) => void (context.bindingId = 'another'),
    person: (context) => void (context.subject = otherUser),
  } as Record<string, (context: { cookies: Record<string, never>; bindingId?: string; subject?: string }) => void>)) {
    const browser = await kit.person();
    const body = fed();
    const given = kit.event(browser, body.stream);
    const answer = failure(kit.send(given));
    await until(() => given.request.body!.locked);
    await kit.other(browser, async (_event, context) => change(context as never));
    body.close();
    assert.deepEqual(await answer, [409, 'Bff.BindingChanged'], label);
  }
  assert.strictEqual(sentDocuments(kit.paths()), 0);
});

test('a strategy without a binding is compared by the other checks', async () => {
  const { bff, person, event } = await browsers();
  const { binding: _binding, ...strategy } = bff.session.strategy;
  const fake = fakeSend([tasselliSuccessResponse({})]);
  const session = createSession({ layer: bff.layer, session: strategy, transport: { config, send: fake.send, routes } });
  const given = event(await person(), randomBytes(5));
  await withUpload({ session }, given, '/documents', (context, file) => session.upstream(given, context, '/documents', { method: 'POST', ...file }));
  assert.strictEqual(fake.calls.length, 1);
});

test('a refresh during the read passes, and so does one the send needs: the same bytes and key go again', async () => {
  let refusals: Response[] = [];
  const kit = await browsers((_request, path) => (path === '/documents' ? refusals.shift() : undefined));
  const browser = await kit.person();
  const body = fed();
  const given = kit.event(browser, body.stream);
  const answer = kit.send(given);
  await until(() => given.request.body!.locked);
  await kit.other(browser, (event, context) => kit.bff.session.refresh(event, context));
  body.close();
  assert.strictEqual((await answer).status, 200);

  const bytes = randomBytes(150_000);
  for (const [refusal, between] of [
    [tasselliErrorResponse('Authentication.InvalidSession', { status: 401 }), '/auth/session/browser/refresh'],
    [tasselliErrorResponse('Authentication.CsrfRejected', { status: 403 }), '/auth/session/browser/context'],
  ] as const) {
    refusals = [refusal];
    const from = kit.calls.length;
    assert.strictEqual((await kit.send(kit.event(browser, bytes))).status, 200);
    const sent = kit.calls.slice(from);
    assert.deepEqual(sent.map((call) => new URL(call.url).pathname), ['/documents', between, '/documents']);
    for (const call of [sent[0]!, sent[2]!]) {
      assert.isTrue(same(new Uint8Array(await call.arrayBuffer()), bytes));
      assert.deepEqual([call.headers.get('idempotency-key'), call.headers.get('content-type')], [key, form]);
    }
  }
});

test('one person gets a quarter of the budget, one file of the largest size, or at most half; the uploads without a session half', () => {
  const most = (total: number, largest: number, owner = 'person:a') => {
    const budget = uploadBudget(total, largest);
    let bytes = 0;
    try {
      for (;;) {
        budget.reserve(owner, 1, 1_000);
        bytes += 3;
      }
    } catch {
      return bytes;
    }
  };
  assert.deepEqual([most(1_200, 10), most(1_200, 150), most(1_200, 200), most(1_200, 10, 'forwarded')], [300, 450, 600, 600]);
  assert.strictEqual(most(60, 10), 30, 'a small budget still takes the largest file of each person');
});

test('one person gets their share of the budget over all browsers, and a full budget is 503', async () => {
  const clock = fakeClock();
  const kit = await browsers(undefined, { uploadBudgetBytes: 60 * MiB });
  const [first, second, stranger, third] = [await kit.person(), await kit.person(), await kit.person(otherUser), await kit.person('11111111-1111-4111-8111-111111111111')];
  const bodies = [fed(), fed()];
  const uploads = [kit.send(kit.event(first, bodies[0]!.stream)), kit.send(kit.event(stranger, bodies[1]!.stream))];
  await until(() => bodies.every(({ stream }) => stream.locked));
  const own = await rejected(kit.send(kit.event(second, randomBytes(1))));
  assert.deepEqual([own.status, own.code, own.retryAfterSeconds], [429, 'Bff.RateLimited', 40]);
  await clock.advance(10_000);
  const busy = await rejected(kit.send(kit.event(third, randomBytes(1))));
  assert.deepEqual([busy.status, busy.code, busy.retryAfterSeconds], [503, 'Bff.UploadsBusy', 30]);
  bodies[1]!.close();
  await uploads[1];
  await kit.send(kit.event(third, randomBytes(1)));
  assert.strictEqual((await failure(kit.send(kit.event(second, randomBytes(1)))))[1], 'Bff.RateLimited');
  bodies[0]!.close();
  await uploads[0];
  await kit.send(kit.event(second, randomBytes(1)));
});

test('while the person is not known, one browser gets the share of a person', async () => {
  const kit = await browsers(undefined, { uploadBudgetBytes: 240 * MiB });
  const [first, second] = [await kit.person(), await kit.person()];
  for (const browser of [first, second]) await kit.other(browser, async (_event, context) => void delete context.subject);
  const bodies = [fed(), fed(), fed()];
  const uploads = [first, first, second].map((browser, index) => kit.send(kit.event(browser, bodies[index]!.stream)));
  await until(() => bodies.every(({ stream }) => stream.locked));
  assert.deepEqual(await failure(kit.send(kit.event(first, randomBytes(1)))), [429, 'Bff.RateLimited']);
  await kit.send(kit.event(second, randomBytes(1)));
  for (const body of bodies) body.close();
  await Promise.all(uploads);
});

test('a live request that waits too long for the lock drops the file, and sends nothing when the lock comes', async () => {
  const kit = await browsers(undefined, { uploadBudgetBytes: 60 * MiB });
  const [browser, elsewhere] = [await kit.person(), await kit.person()];
  const clock = fakeClock();
  const body = fed();
  const given = kit.event(browser, body.stream);
  let ran = false;
  const upload = rejected(withUpload(kit.bff, given, '/documents', async () => void (ran = true)));
  await until(() => given.request.body!.locked);
  const lock = deferred();
  let holds = false;
  const holder = kit.other(browser, async () => {
    holds = true;
    await lock.promise;
  });
  await until(() => holds);
  body.close();
  for (let turns = 0; turns < 20; turns++) await turn();
  const waiting = await rejected(kit.send(kit.event(elsewhere, randomBytes(1))));
  assert.deepEqual([waiting.code, waiting.retryAfterSeconds], ['Bff.RateLimited', 120], 'a finished file that waits counts too');
  await clock.advance(109_999);
  assert.strictEqual((await rejected(kit.send(kit.event(elsewhere, randomBytes(1))))).code, 'Bff.RateLimited');
  await clock.advance(1);
  const { status, code } = await upload;
  assert.deepEqual([status, code], [503, 'Bff.UploadsBusy']);
  await kit.send(kit.event(elsewhere, randomBytes(1)));
  lock.resolve();
  await holder;
  await kit.other(browser, async () => undefined);
  assert.isFalse(ran);
});

test('a slow send that is refreshed and repeated stays counted, with the time of each call', async () => {
  const waits: Deferred<Response>[] = [];
  const slow = await browsers((_request, path) => {
    if (path !== '/documents' && path !== '/auth/session/browser/refresh') return undefined;
    const answer = deferred<Response>();
    waits.push(answer);
    return answer.promise;
  }, { uploadBudgetBytes: 60 * MiB });
  const [mine, beside] = [await slow.person(), await slow.person()];
  const clock = fakeClock();
  const body = fed();
  const upload = slow.send(slow.event(mine, body.stream));
  body.close();
  const counted = async () => (await rejected(slow.send(slow.event(beside, randomBytes(1))))).retryAfterSeconds;
  await until(() => waits.length === 1);
  assert.strictEqual(await counted(), 30, 'the time limit of the route and 10 seconds');
  await clock.advance(19_000);
  waits[0]!.resolve(tasselliErrorResponse('Authentication.InvalidSession', { status: 401 }));
  await until(() => waits.length === 2);
  assert.strictEqual(await counted(), 40, 'the refresh has the time limit of the transport');
  await clock.advance(25_000);
  waits[1]!.resolve(tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() }));
  await until(() => waits.length === 3);
  assert.strictEqual(await counted(), 30);
  await clock.advance(19_000);
  waits[2]!.resolve(tasselliSuccessResponse({}));
  assert.strictEqual((await upload).status, 200);
  assert.strictEqual(sentDocuments(slow.paths()), 2);
});

test('what a dropped request held is free after its end, in each phase', async () => {
  const kit = await browsers(undefined, { uploadBudgetBytes: 60 * MiB });
  const next = async (label: string) => {
    const free = await kit.person();
    return { full: async () => assert.strictEqual((await failure(kit.send(kit.event(free, randomBytes(1)))))[1], 'Bff.RateLimited', label), free: () => kit.send(kit.event(free, randomBytes(1))) };
  };
  const never = new Promise<never>(() => undefined);
  const phases: Record<string, [number, (browser: Awaited<ReturnType<typeof kit.person>>) => Promise<unknown>]> = {
    read: [40_000, async (browser) => {
      const given = kit.event(browser, fed().stream);
      void kit.send(given).catch(() => undefined);
      await until(() => given.request.body!.locked);
    }],
    wait: [120_000, async (browser) => {
      const body = fed();
      const given = kit.event(browser, body.stream);
      void kit.send(given).catch(() => undefined);
      await until(() => given.request.body!.locked);
      let holds = false;
      void kit.other(browser, () => ((holds = true), never));
      await until(() => holds);
      body.close();
      for (let turns = 0; turns < 20; turns++) await turn();
    }],
    send: [10_000, async (browser) => {
      const body = fed();
      body.close();
      let runs = false;
      void withUpload(kit.bff, kit.event(browser, body.stream), '/documents', () => ((runs = true), never));
      await until(() => runs);
    }],
  };
  for (const [label, [ms, start]] of Object.entries(phases)) {
    const [browser, after] = [await kit.person(), await next(label)];
    const clock = fakeClock();
    await start(browser);
    clock.dropRequests();
    await clock.advance(ms - 1);
    await after.full();
    clock.dropRequests();
    await clock.advance(1);
    await after.free();
    Date.now = real.now;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test('two of the largest files travel at once, each sent twice, and give their memory back', async () => {
  const refused = new Set<string>();
  const kit = await browsers((request, path) => {
    const session = /client=([^;]+)/.exec(request.headers.get('cookie') ?? '')?.[1] ?? '';
    if (path !== '/documents' || refused.has(session)) return undefined;
    refused.add(session);
    return tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
  }, { uploadBudgetBytes: 64 * MiB });
  const people = [await kit.person(), await kit.person(otherUser)];
  for (let round = 0; round < 2; round++) {
    refused.clear();
    const files = await Promise.all(people.map((browser) => kit.send(kit.event(browser, randomBytes(10 * MiB)))));
    assert.deepEqual(files.map(({ status }) => status), [200, 200]);
    assert.strictEqual(sentDocuments(kit.paths()), 4);
    // The test keeps no file: each call holds a copy.
    kit.calls.length = 0;
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// With a step-up

const elevatePath = '/auth/session/browser/elevate';
type Kit = Awaited<ReturnType<typeof browsers>>;
type Held = Partial<NonNullable<Parameters<Parameters<Kit['bff']['layer']['withContext']>[1]>[0]['stepUp']>>;

/** Browsers whose backend opens a window of `windowMs` for a proof; `elevate` and `documents` answer in its place, once each. */
async function steppedUp({ elevate = [], documents = [], windowMs = 300_000, ...extra }: { elevate?: (Response | Promise<Response>)[]; documents?: (Response | Promise<Response>)[]; windowMs?: number } & NonNullable<Parameters<typeof browsers>[1]> = {}) {
  const kit = await browsers((_request, path) => {
    if (path === elevatePath) return elevate.shift() ?? tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: new Date(Date.now() + windowMs).toISOString(), elevatedAssurance: 3 }) });
    return path === '/documents' ? documents.shift() : undefined;
  }, extra);
  type Browser = Awaited<ReturnType<typeof kit.person>>;
  const context = <T>(browser: Browser, read: (context: Parameters<Parameters<typeof kit.bff.layer.withContext>[1]>[0]) => T) => kit.other(browser, async (_event, held) => read(held));
  const hold = (browser: Browser, proof: Held = {}) =>
    kit.other(browser, async (event, held) => {
      kit.bff.elevation.holdProof(held, { proof: 'proof-1' }, event);
      Object.assign(held.stepUp!, proof);
    });
  const open = (browser: Browser, ms = 300_000) => context(browser, (held) => void (held.elevatedUntil = Date.now() + ms));
  const proofOf = (browser: Browser) => context(browser, ({ stepUp }) => stepUp && [stepUp.token, stepUp.used === true]);
  const send = (given: RequestEvent) => withUpload(kit.bff, given, '/documents', (held, file) => kit.bff.elevation.stepUpWrite(given, held, '/documents', undefined, { ...file }), { stepUp: true });
  const exchanges = () => kit.paths().filter((path) => path === elevatePath).length;
  /** The refusal of an upload whose body nobody read and whose file nobody got. */
  const unread = async (browser: Browser, expected: [number, string], label?: string) => {
    const given = kit.event(browser, randomBytes(10));
    const error = await rejected(send(given));
    assert.deepEqual([error.status, error.code], expected, label);
    assert.isFalse(given.request.bodyUsed || given.request.body!.locked, label);
    assert.strictEqual(sentDocuments(kit.paths()), 0, label);
    return error;
  };
  return { ...kit, context, hold, openWindow: open, proofOf, send, exchanges, unread };
}
const unspent = ['proof-1', false];

test('with stepUp, a file goes with an open window', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.openWindow(browser);
  const bytes = randomBytes(1_000);
  assert.strictEqual((await kit.send(kit.event(browser, bytes))).status, 200);
  assert.strictEqual(kit.exchanges(), 0);
  const call = kit.calls.at(-1)!;
  assert.isTrue(same(new Uint8Array(await call.arrayBuffer()), bytes));
  assert.deepEqual([call.headers.get('idempotency-key'), call.headers.get('content-type'), call.headers.get('x-tasselli-step-up')], [key, form, null]);
});

test('with stepUp, a held proof opens a new window under one that is open, for a longer or a stronger one', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.hold(browser);
  const clock = fakeClock();
  await kit.openWindow(browser, 5_000);
  const body = fed();
  const given = kit.event(browser, body.stream);
  const upload = kit.send(given);
  await until(() => given.request.body!.locked);
  await clock.advance(20_000);
  body.close();
  assert.strictEqual((await upload).status, 200, 'the read outlasts the first window');
  assert.deepEqual(kit.paths().slice(-2), [elevatePath, '/documents']);
  assert.isUndefined(await kit.proofOf(browser));
});

test('with stepUp, an open window carries the file when the host opens no other or limits the exchange; other refusals end the upload', async () => {
  for (const [refusal, expected] of [
    [tasselliSessionErrorResponse('Authentication.ElevationUnavailable'), undefined],
    [new Response(null, { status: 429, headers: { 'retry-after': '5' } }), undefined],
    [tasselliErrorResponse('Authentication.AccessDenied', { status: 403 }), [403, 'Authentication.AccessDenied']],
    [tasselliSessionErrorResponse('Authentication.SessionRestricted', { status: 403 }), [403, 'Authentication.SessionRestricted']],
  ] as [Response, [number, string] | undefined][]) {
    const kit = await steppedUp({ elevate: [refusal] });
    const browser = await kit.person();
    await kit.openWindow(browser);
    await kit.hold(browser);
    if (expected) await kit.unread(browser, expected);
    else assert.strictEqual((await kit.send(kit.event(browser, randomBytes(10)))).status, 200);
    assert.strictEqual(kit.exchanges(), 1);
    assert.deepEqual(await kit.proofOf(browser), unspent, expected?.[1]);
  }
});

test('with stepUp, a new window that has already ended on the clock of the BFF is 503 before the read', async () => {
  const kit = await steppedUp({ windowMs: -1_000 });
  const browser = await kit.person();
  await kit.hold(browser);
  await kit.unread(browser, [503, 'Bff.InvalidConfiguration']);
  assert.strictEqual(kit.exchanges(), 1);
});

test('with stepUp, a file goes at most once after an exchange that was sent again for a lapsed session', async () => {
  const refusals = { 'Authentication.CsrfRejected': 403, 'Authentication.InvalidSession': 401 };
  for (const [code, status] of Object.entries(refusals)) {
    const kit = await steppedUp({
      stepUp: { replayElevation: 'same-proof' },
      elevate: [tasselliSessionErrorResponse('Authentication.InvalidSession')],
      documents: [tasselliErrorResponse(code, { status }), tasselliErrorResponse(code, { status })],
    });
    const browser = await kit.person();
    await kit.hold(browser);
    assert.deepEqual(await failure(kit.send(kit.event(browser, randomBytes(10)))), [status, code]);
    assert.deepEqual([kit.exchanges(), sentDocuments(kit.paths())], [2, 1], code);
    // The next upload is a request of its own, and is repeated as any other.
    assert.strictEqual((await kit.send(kit.event(browser, randomBytes(10)))).status, 200);
    assert.deepEqual([kit.exchanges(), sentDocuments(kit.paths())], [2, 3], code);
  }
});

test('with stepUp, a held proof is spent on a window before the file is read, and never goes in the header', async () => {
  const answer = deferred<Response>();
  const kit = await steppedUp({ elevate: [answer.promise] });
  const browser = await kit.person();
  await kit.hold(browser);
  // What a route that refused a window leaves behind: the next proof of a JSON write goes in the header.
  await kit.context(browser, (context) => void (context.freshProof = Date.now() + 60_000));
  const given = kit.event(browser, randomBytes(10));
  const upload = kit.send(given);
  await until(() => kit.exchanges());
  assert.isFalse(given.request.body!.locked, 'the file waits for the window');
  answer.resolve(tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: new Date(Date.now() + 300_000).toISOString(), elevatedAssurance: 3 }) }));
  assert.strictEqual((await upload).status, 200);
  assert.deepEqual(kit.paths().slice(-2), [elevatePath, '/documents']);
  assert.deepEqual(await kit.calls.at(-2)!.json(), { proof: 'proof-1' });
  assert.isNull(kit.calls.at(-1)!.headers.get('x-tasselli-step-up'));
  assert.isUndefined(await kit.proofOf(browser));
  await kit.send(kit.event(browser, randomBytes(10)));
  assert.strictEqual(kit.exchanges(), 1, 'the next file goes with the same window');
});

test('with stepUp, neither a window nor a proof it may spend is 409 before the read', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.unread(browser, [409, 'Bff.StepUpRequired']);
  await kit.openWindow(browser, -1);
  await kit.unread(browser, [409, 'Bff.StepUpRequired'], 'a window that ended');
  for (const [label, proof] of Object.entries({ 'an account change': { purpose: 'accountChange' }, 'an action': { action: 'challenge-1' } } as Record<string, Held>)) {
    await kit.hold(browser, proof);
    await kit.unread(browser, [409, 'Bff.StepUpRequired'], label);
    assert.deepEqual(await kit.proofOf(browser), unspent, label);
  }
  for (const [label, proof] of Object.entries({ spent: { used: true }, expired: { expiresAt: Date.now() - 1 } } as Record<string, Held>)) {
    await kit.hold(browser, proof);
    await kit.unread(browser, [409, 'Bff.StepUpRequired'], label);
  }
  assert.strictEqual(kit.exchanges(), 0);
});

test('with stepUp, every check of an upload comes before the proof', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.hold(browser);
  for (const [headers, expected] of [
    [{ 'x-app-csrf': 'x'.repeat(43) }, [403, 'Bff.CsrfRejected']],
    [{ 'content-type': 'text/html' }, [415, 'Bff.UnsupportedMediaType']],
    [{ 'content-length': String(10 * MiB + 1) }, [413, 'Bff.InputTooLarge']],
    [{ 'idempotency-key': 'short' }, [400, 'Bff.InvalidRequest']],
  ] as [Record<string, string>, [number, string]][]) {
    assert.deepEqual(await failure(kit.send(kit.event(browser, randomBytes(1), { headers }))), expected);
  }
  assert.strictEqual(kit.exchanges(), 0);
  assert.deepEqual(await kit.proofOf(browser), unspent);
});

test('with stepUp, a strategy without windows is 503 at once, and so is a bff without the elevation of the Kit', async () => {
  const kit = await steppedUp({ stepUp: { strategy: proofHeader() } });
  const browser = await kit.person();
  await kit.hold(browser);
  await kit.unread(browser, [503, 'Bff.InvalidConfiguration']);
  assert.deepEqual(await kit.proofOf(browser), unspent);
  const other = await steppedUp();
  const person = await other.person();
  await other.openWindow(person);
  for (const bff of [{ session: other.bff.session }, { session: other.bff.session, elevation: { ...other.bff.elevation } }]) {
    assert.deepEqual(await failure(withUpload(bff, other.event(person, randomBytes(1)), '/documents', async () => assert.fail('the action does not run'), { stepUp: true })), [503, 'Bff.InvalidConfiguration']);
  }
});

test('with stepUp, a host that opens no window is 503, and one that limits the exchange 429: the proof stays unspent', async () => {
  const kit = await steppedUp({
    elevate: [tasselliSessionErrorResponse('Authentication.ElevationUnavailable'), new Response(null, { status: 429, headers: { 'retry-after': '5' } })],
  });
  const browser = await kit.person();
  await kit.hold(browser);
  await kit.unread(browser, [503, 'Bff.InvalidConfiguration']);
  assert.deepEqual(await kit.proofOf(browser), unspent);
  const limited = await kit.unread(browser, [429, 'Backend.RateLimited']);
  assert.strictEqual(limited.retryAfterSeconds, 5);
  assert.deepEqual(await kit.proofOf(browser), unspent);
  assert.strictEqual((await kit.send(kit.event(browser, randomBytes(10)))).status, 200, 'the same proof opens the window later');
  assert.strictEqual(kit.exchanges(), 3);
});

test('with stepUp, any other refusal of the exchange ends the upload before the read, as it ends a step-up write', async () => {
  for (const [refusal, expected, proof] of [
    [tasselliSessionErrorResponse('Authentication.InvalidProof', { status: 400 }), [409, 'Bff.StepUpRequired'], undefined],
    [tasselliErrorResponse('Authentication.AccessDenied', { status: 403 }), [403, 'Authentication.AccessDenied'], unspent],
    [tasselliSessionErrorResponse('Authentication.SessionRestricted', { status: 403 }), [403, 'Authentication.SessionRestricted'], unspent],
  ] as [Response, [number, string], unknown][]) {
    const kit = await steppedUp({ elevate: [refusal] });
    const browser = await kit.person();
    await kit.hold(browser);
    await kit.unread(browser, expected);
    assert.deepEqual(await kit.proofOf(browser), proof, expected[1]);
  }
});

test('with stepUp, a backend that asks for a proof is 503 while the window is open, and 409 once it ended', async () => {
  for (const code of ['Authentication.StepUpRequired', 'Authentication.ReauthenticationRequired', 'Authentication.InvalidProof']) {
    const answers = [deferred<Response>(), deferred<Response>()];
    const kit = await steppedUp({ documents: answers.map(({ promise }) => promise) });
    const browser = await kit.person();
    const clock = fakeClock();
    await kit.openWindow(browser, 10_000);
    const refusal = () => tasselliErrorResponse(code, { status: 401 });
    const first = failure(kit.send(kit.event(browser, randomBytes(10))));
    await until(() => sentDocuments(kit.paths()) === 1);
    answers[0]!.resolve(refusal());
    assert.deepEqual(await first, [503, 'Bff.InvalidConfiguration'], code);
    const second = failure(kit.send(kit.event(browser, randomBytes(10))));
    await until(() => sentDocuments(kit.paths()) === 2);
    await clock.advance(10_000);
    answers[1]!.resolve(refusal());
    assert.deepEqual(await second, [409, 'Bff.StepUpRequired'], code);
    assert.isUndefined(await kit.context(browser, ({ freshProof }) => freshProof), 'the next proof still opens a window');
    assert.strictEqual(sentDocuments(kit.paths()), 2);
    Date.now = real.now;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test('with stepUp, a window that ends while the file is read or waits for the lock is 409 with nothing sent', async () => {
  for (const phase of ['read', 'wait']) {
    const kit = await steppedUp({ windowMs: 20_000 });
    const browser = await kit.person();
    await kit.hold(browser);
    const clock = fakeClock();
    const body = fed();
    const given = kit.event(browser, body.stream);
    let ran = false;
    const upload = failure(withUpload(kit.bff, given, '/documents', async () => void (ran = true), { stepUp: true }));
    await until(() => given.request.body!.locked);
    // Verified again meanwhile, in another tab: only a new upload spends it.
    await kit.hold(browser);
    const lock = deferred();
    let holds = false;
    const holder = phase === 'wait' ? kit.other(browser, () => ((holds = true), lock.promise)) : undefined;
    if (phase === 'wait') {
      await until(() => holds);
      body.close();
      for (let turns = 0; turns < 20; turns++) await turn();
    }
    await clock.advance(20_000);
    if (phase === 'read') body.close();
    lock.resolve();
    await holder;
    assert.deepEqual(await upload, [409, 'Bff.StepUpRequired'], phase);
    assert.isFalse(ran, phase);
    assert.strictEqual(kit.exchanges(), 1, phase);
    assert.deepEqual(await kit.proofOf(browser), unspent, phase);
    Date.now = real.now;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
  }
});

test('with stepUp, a session that changed counts before a window that ended', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.openWindow(browser);
  const body = fed();
  const given = kit.event(browser, body.stream);
  const upload = failure(kit.send(given));
  await until(() => given.request.body!.locked);
  await kit.context(browser, (context) => void Object.assign(context, { bindingId: 'another', elevatedUntil: Date.now() - 1 }));
  body.close();
  assert.deepEqual(await upload, [409, 'Bff.BindingChanged']);
});

test('with stepUp, a session renewed around the exchange keeps the upload; one that lapses in it asks again', async () => {
  const before = await steppedUp();
  const early = await before.person();
  await before.hold(early);
  await before.context(early, ({ cookies }) => void (cookies['__Host-tasselli-access']!.expiresAt = Date.now() + 1_000));
  assert.strictEqual((await before.send(before.event(early, randomBytes(10)))).status, 200);
  assert.deepEqual(before.paths().slice(-3), ['/auth/session/browser/refresh', elevatePath, '/documents']);

  // The binding moves with the answer that opens the window: the file belongs to what the session is after it.
  const rotated = await steppedUp({
    elevate: [tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: new Date(Date.now() + 300_000).toISOString(), elevatedAssurance: 3 }) }, { cookies: tasselliGrantCookies() })],
  });
  const moving = await rotated.person();
  await rotated.hold(moving);
  const binding = await rotated.context(moving, ({ bindingId }) => bindingId);
  assert.strictEqual((await rotated.send(rotated.event(moving, randomBytes(10)))).status, 200);
  assert.notStrictEqual(await rotated.context(moving, ({ bindingId }) => bindingId), binding);

  const lapse = await steppedUp({ elevate: [tasselliSessionErrorResponse('Authentication.InvalidSession')] });
  const browser = await lapse.person();
  await lapse.hold(browser);
  await lapse.unread(browser, [409, 'Bff.StepUpRequired']);
  assert.deepEqual(lapse.paths().slice(-2), [elevatePath, '/auth/session/browser/refresh']);
  await lapse.hold(browser);
  assert.strictEqual((await lapse.send(lapse.event(browser, randomBytes(10)))).status, 200);
});

test('with stepUp, two uploads of one browser at the same time share the window one proof opened', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.hold(browser);
  const answers = await Promise.all([1, 2].map(() => kit.send(kit.event(browser, randomBytes(10)))));
  assert.deepEqual(answers.map(({ status }) => status), [200, 200]);
  assert.deepEqual([kit.exchanges(), sentDocuments(kit.paths())], [1, 2]);
});

test('with stepUp, an exchange without an answer holds no memory', async () => {
  const kit = await steppedUp({ elevate: [new Promise<Response>(() => undefined)], uploadBudgetBytes: 60 * MiB });
  const [browser, elsewhere] = [await kit.person(), await kit.person()];
  await kit.hold(browser);
  await kit.openWindow(elsewhere);
  void kit.send(kit.event(browser, fed().stream)).catch(() => undefined);
  await until(() => kit.exchanges());
  const largest = fed();
  largest.close();
  assert.strictEqual((await kit.send(kit.event(elsewhere, largest.stream))).status, 200, 'the share of the person is free');
});

test('a step-up write takes a file in place of the input, with its type, and only under a window', async () => {
  const kit = await steppedUp();
  const browser = await kit.person();
  await kit.hold(browser);
  const given = kit.event(browser, randomBytes(10));
  await withUpload(kit.bff, given, '/documents', async (context, file) => {
    const write = (input: unknown, options: object) => kit.bff.elevation.stepUpWrite(given, context, '/documents', input, options);
    const refusals: [unknown, object][] = [
      [{ a: 1 }, file],
      [null, file],
      [undefined, { rawBody: file.rawBody }],
      [undefined, { contentType: file.contentType }],
      [undefined, { rawBody: 'text', contentType: 'text/plain' }],
      [undefined, { ...file, fresh: true }],
      [undefined, { ...file, accountChange: true }],
      [undefined, { ...file, action: 'challenge-1' }],
    ];
    for (const [input, options] of refusals) {
      const error = await write(input, options).then(() => undefined, (thrown: unknown) => thrown);
      assert.instanceOf(error, TypeError, JSON.stringify(Object.keys(options)));
    }
    assert.deepEqual(await failure(write(undefined, file)), [409, 'Bff.StepUpRequired'], 'no window, though a proof is held');
    assert.deepEqual([context.stepUp?.token, context.stepUp?.used === true], unspent);
  });
  assert.deepEqual([kit.exchanges(), sentDocuments(kit.paths())], [0, 0]);

  const header = await steppedUp({ stepUp: { strategy: proofHeader() } });
  const person = await header.person();
  const upload = header.event(person, randomBytes(10));
  assert.deepEqual(await failure(withUpload(header.bff, upload, '/documents', (context, file) => header.bff.elevation.stepUpWrite(upload, context, '/documents', undefined, { ...file }))), [503, 'Bff.InvalidConfiguration']);
});
