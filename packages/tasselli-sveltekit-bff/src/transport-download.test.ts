import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { fileResponse } from './files.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  memoryContextStore,
  requestEvent,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliSessionGrant,
  tasselliSessionResponse,
  type FakeResponder,
} from './testing.ts';
import { AppError, createTransport, errorResponse, type RouteMatcher, type TransportOptions, type UpstreamObservation } from './transport.ts';

const settings = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
};
const config = defineBffConfig(() => settings);
const path = '/documents/1/content';
const routes: RouteMatcher[] = [
  { method: 'GET', path: /^\/documents\/[0-9]+\/content$/, download: true, name: 'documents.content' },
  { method: 'POST', path: /^\/exports$/, download: true },
  { method: 'GET', path: /^\/documents\/[0-9]+$/ },
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let turn = 0; turn < 500 && !check(); turn++) await sleep(10);
  assert.isTrue(check(), check.toString());
}

// Larger than one chunk of any runtime, and not text in any encoding.
function randomBytes(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let from = 0; from < size; from += 65_536) crypto.getRandomValues(bytes.subarray(from, Math.min(size, from + 65_536)));
  return bytes;
}
const same = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index]);
const bytesOf = async (body: ReadableStream<Uint8Array>) => new Uint8Array(await new Response(body).arrayBuffer());

// A backend body fed by the test, which says when it was cancelled.
function fed(...chunks: Uint8Array[]) {
  const state = { cancelled: 0, controller: undefined as unknown as ReadableStreamDefaultController<Uint8Array> };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      state.controller = controller;
      for (const chunk of chunks) controller.enqueue(chunk);
    },
    cancel: () => void state.cancelled++,
  });
  return { state, body };
}

function setup(respond: FakeResponder | Response[], extra: Partial<TransportOptions> = {}) {
  const seen: UpstreamObservation[] = [];
  const signals: AbortSignal[] = [];
  const fake = fakeSend(respond);
  const send: TransportOptions['send'] = (event) => {
    const target = fake.send(event);
    return { ...target, fetch: (input, init) => (signals.push(init!.signal!), target.fetch(input, init)) };
  };
  const transport = createTransport({ config, send, routes, observe: (observation) => void seen.push(observation), ...extra });
  const outcomes = () => seen.map(({ outcome, status, errorCode }) => [outcome, status, errorCode]);
  return { transport, calls: fake.calls, seen, signals, outcomes };
}

async function rejected(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, AppError);
    return error as AppError;
  }
  assert.fail('expected a rejection');
}

test('a file arrives byte for byte, and is reported once its body has ended', async () => {
  const bytes = randomBytes(700_000);
  const { transport, calls, outcomes } = setup([
    new Response(bytes, { headers: { 'content-type': 'image/png', 'content-length': String(bytes.length), 'content-disposition': 'attachment; filename="a.png"' } }),
  ]);
  const event = requestEvent({ headers: { range: 'bytes=0-1', 'if-range': '"x"' } });
  const result = await transport.upstream(event, path);
  assert.deepEqual([result.status, result.data], [200, null]);
  assert.deepEqual([result.file!.contentType, result.file!.contentDisposition, result.file!.contentLength], ['image/png', 'attachment; filename="a.png"', bytes.length]);
  assert.deepEqual(outcomes(), [], 'the body is still to come');
  assert.isTrue(same(await bytesOf(result.file!.body), bytes));
  assert.deepEqual(outcomes(), [['ok', 200, undefined]]);
  assert.deepEqual([calls[0]!.headers.get('accept'), calls[0]!.headers.get('accept-encoding')], ['*/*', 'identity']);
  assert.isFalse(calls[0]!.headers.has('range') || calls[0]!.headers.has('if-range'));
});

test('a success is a file whatever its type, JSON and an empty body included, and parse does not see it', async () => {
  const { transport, outcomes } = setup([
    new Response('\ufeff{"a":1}', { headers: { 'content-type': 'application/json' } }),
    new Response(null, { status: 200, headers: { 'content-length': '0' } }),
    new Response('a,b', { status: 201 }),
  ]);
  const parse = () => assert.fail('a file is not parsed');
  const json = await transport.upstream(requestEvent(), path, { parse });
  assert.deepEqual([...(await bytesOf(json.file!.body))], [0xef, 0xbb, 0xbf, ...new TextEncoder().encode('{"a":1}')]);
  const empty = await transport.upstream(requestEvent(), path);
  assert.deepEqual([empty.file!.contentLength, (await bytesOf(empty.file!.body)).length], [0, 0]);
  const exported = await transport.upstream(requestEvent({ method: 'POST' }), '/exports', { method: 'POST', body: { year: 2026 } });
  assert.deepEqual([exported.status, new TextDecoder().decode(await bytesOf(exported.file!.body))], [201, 'a,b']);
  assert.deepEqual(outcomes(), [['ok', 200, undefined], ['ok', 200, undefined], ['ok', 201, undefined]]);
});

test('a 204 has no file; part of a file, a 205, a redirect and a 304 are refused', async () => {
  const { transport, outcomes } = setup([
    new Response(null, { status: 204 }),
    ...[206, 205, 302, 304].map((status) => new Response(status === 206 ? 'ab' : null, { status, headers: { location: '/x' } })),
  ]);
  const none = await transport.upstream(requestEvent(), path);
  assert.deepEqual([none.status, 'file' in none], [204, false]);
  for (let turn = 0; turn < 4; turn++) {
    const error = await rejected(transport.upstream(requestEvent(), path));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidBackendResponse', 502]);
  }
  assert.deepEqual(outcomes().map(([outcome]) => outcome), ['ok', 'error', 'error', 'error', 'error']);
});

test('an error of a download route is JSON and an AppError', async () => {
  const { transport, outcomes } = setup([
    tasselliErrorResponse('Authentication.InvalidSession', { status: 401 }),
    tasselliErrorResponse('Authentication.StepUpRequired', { status: 403 }),
    tasselliErrorResponse('Documents.Gone', { status: 404 }),
    new Response('<h1>oops</h1>', { status: 500, headers: { 'content-type': 'text/html' } }),
  ]);
  const errors = [];
  for (let turn = 0; turn < 4; turn++) errors.push(await rejected(transport.upstream(requestEvent(), path)));
  const answers = await Promise.all(errors.map(async (error) => {
    const response = errorResponse(error, requestEvent());
    const { code, source } = (await response.json()) as { code: string; source: string };
    return [code, response.status, source, response.headers.get('content-type')];
  }));
  assert.deepEqual(answers, [
    ['Authentication.InvalidSession', 401, 'backend', 'application/json'],
    ['Authentication.StepUpRequired', 403, 'backend', 'application/json'],
    ['Documents.Gone', 404, 'backend', 'application/json'],
    ['Backend.RequestFailed', 500, 'backend', 'application/json'],
  ]);
  assert.lengthOf(outcomes(), 4);
});

test('a route without download is decoded and asked for JSON as before, and has no file', async () => {
  const { transport, calls, outcomes } = setup([new Response('%PDF', { headers: { 'content-type': 'application/pdf' } }), new Response('{"a":1}', { status: 206, headers: { 'content-type': 'application/json' } })]);
  const result = await transport.upstream(requestEvent(), '/documents/1');
  assert.deepEqual([result.data, 'file' in result], [null, false]);
  assert.deepEqual((await transport.upstream(requestEvent(), '/documents/1')).data, { a: 1 });
  assert.deepEqual([calls[0]!.headers.get('accept'), calls[0]!.headers.get('accept-encoding')], ['application/json', null]);
  assert.deepEqual(outcomes(), [['ok', 200, undefined], ['ok', 206, undefined]]);
});

test('download is a boolean, and refused together with redirect, conditional and confirmable', () => {
  const create = (extra: object) => () => createTransport({ config, routes: [{ method: 'GET', path: /^\/x$/, ...extra } as RouteMatcher] });
  for (const extra of [{ redirect: true }, { conditional: true }, { confirmable: true }]) {
    assert.throws(create({ download: true, ...extra }), TypeError, 'download together');
    assert.doesNotThrow(create({ download: false, ...extra }));
  }
  assert.throws(create({ download: 'yes' }), TypeError, 'boolean');
});

test('a compressed answer has no length, and neither has a malformed one', async () => {
  const { transport } = setup([
    new Response('abc', { headers: { 'content-encoding': 'gzip', 'content-length': '999' } }),
    new Response('abc', { headers: { 'content-length': '3, 3' } }),
  ]);
  for (let turn = 0; turn < 2; turn++) {
    const { file } = await transport.upstream(requestEvent(), path);
    assert.strictEqual(file!.contentLength, null);
    assert.strictEqual((await bytesOf(file!.body)).length, 3);
  }
});

test('a file with fewer or more bytes than declared never looks complete', async () => {
  for (const declared of ['5', '2']) {
    const { transport, outcomes } = setup([new Response('abc', { headers: { 'content-length': declared } })]);
    const { file } = await transport.upstream(requestEvent(), path);
    // Read by hand: a runtime may check the length by itself when it reads the whole body.
    const reader = file!.body.getReader();
    const error = await rejected((async () => { while (!(await reader.read()).done); })());
    assert.strictEqual(error.code, 'Bff.BackendUnavailable');
    assert.deepEqual(outcomes(), [['error', 200, 'Bff.BackendUnavailable']]);
  }
});

test('a backend that breaks off fails the stream', async () => {
  const { state, body } = fed(randomBytes(10));
  const { transport, outcomes } = setup([new Response(body)]);
  const reader = (await transport.upstream(requestEvent(), path)).file!.body.getReader();
  assert.strictEqual((await reader.read()).value!.length, 10);
  state.controller.error(new TypeError('reset with a secret address'));
  const error = await rejected(reader.read());
  assert.deepEqual([error.code, error.message.includes('secret')], ['Bff.BackendUnavailable', false]);
  assert.deepEqual(outcomes(), [['error', 200, 'Bff.BackendUnavailable']]);
});

test('a browser that leaves cancels the body and aborts the call', async () => {
  const { state, body } = fed(randomBytes(10));
  const { transport, signals, outcomes } = setup([new Response(body)]);
  const reader = (await transport.upstream(requestEvent(), path)).file!.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.isTrue(signals[0]!.aborted);
  assert.strictEqual(state.cancelled, 1);
  assert.deepEqual(outcomes(), [['aborted', 200, 'Bff.BackendUnavailable']]);
});

test('the abort of the request ends a download before its headers and during its body', async () => {
  const waiting = setup(() => new Promise<Response>(() => undefined));
  const first = new AbortController();
  const call = rejected(waiting.transport.upstream(requestEvent({ signal: first.signal }), path));
  await until(() => waiting.signals.length === 1);
  first.abort();
  assert.strictEqual((await call).code, 'Bff.BackendUnavailable');
  assert.isTrue(waiting.signals[0]!.aborted);

  const { state, body } = fed(randomBytes(10));
  const { transport, outcomes } = setup([new Response(body)]);
  const second = new AbortController();
  const reader = (await transport.upstream(requestEvent({ signal: second.signal }), path)).file!.body.getReader();
  await reader.read();
  const next = rejected(reader.read());
  second.abort();
  assert.strictEqual((await next).code, 'Bff.BackendUnavailable');
  await reader.cancel().catch(() => undefined);
  assert.strictEqual(state.cancelled, 1);
  assert.deepEqual([...waiting.outcomes(), ...outcomes()], [['aborted', undefined, 'Bff.BackendUnavailable'], ['aborted', 200, 'Bff.BackendUnavailable']], 'each reported once');
});

test('the time limit starts again with each chunk, and ends a backend that stalls', async () => {
  const { state, body } = fed();
  const { transport, signals, outcomes, seen } = setup(() => sleep(700).then(() => new Response(body)), { timeoutMs: 1_000 });
  const reader = (await transport.upstream(requestEvent(), path)).file!.body.getReader();
  for (let turn = 0; turn < 3; turn++) {
    await sleep(400);
    state.controller.enqueue(randomBytes(3));
    assert.strictEqual((await reader.read()).value!.length, 3);
  }
  assert.strictEqual((await rejected(reader.read())).code, 'Bff.BackendUnavailable');
  assert.isTrue(signals[0]!.aborted);
  assert.strictEqual(state.cancelled, 1);
  assert.deepEqual(outcomes(), [['timeout', 200, 'Bff.BackendUnavailable']]);
  assert.isAbove(seen[0]!.durationMs, 2_000, 'longer in all than the limit');
});

test('it ends a browser that stalls, and a body nobody reads', async () => {
  for (const reads of [1, 0]) {
    const { state, body } = fed(randomBytes(10), randomBytes(10));
    const { transport, signals, outcomes } = setup([new Response(body)], { routes: [{ ...routes[0]!, timeoutMs: 500 }] });
    const reader = (await transport.upstream(requestEvent(), path)).file!.body.getReader();
    for (let turn = 0; turn < reads; turn++) await reader.read();
    await until(() => outcomes().length === 1);
    assert.deepEqual(outcomes(), [['timeout', 200, 'Bff.BackendUnavailable']]);
    assert.isTrue(signals[0]!.aborted);
    assert.strictEqual(state.cancelled, 1);
    assert.strictEqual((await rejected(reader.read())).code, 'Bff.BackendUnavailable', 'whoever comes back finds a broken file');
  }
});

const prefix = '__Host-tasselli-';
test('a session is refreshed before the file, which goes on after its context has closed', async () => {
  const sessionConfig = defineBffConfig(() => ({ ...settings, stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }), { sealedContext: true });
  const bytes = randomBytes(200_000);
  const { state, body } = fed(bytes.slice(0, 100_000));
  const answers: Record<string, Response[]> = {
    [`GET ${path}`]: [tasselliErrorResponse('Authentication.InvalidSession', { status: 401 }), new Response(body, { headers: { 'content-type': 'application/pdf' } })],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies({ access: 'a2' }) })],
    'GET /documents/1': [new Response('{"a":1}', { headers: { 'content-type': 'application/json' } })],
  };
  const fake = fakeSend((request) => answers[`${request.method} ${new URL(request.url).pathname}`]?.shift() ?? assert.fail(`unexpected ${request.url}`));
  const layer = createContextLayer({ config: sessionConfig, store: memoryContextStore() });
  const session = createSession({ layer, transport: { config: sessionConfig, send: fake.send, routes } });
  let id = '';
  const run = async <T>(action: (context: KitContext<null>, event: ReturnType<typeof requestEvent>) => Promise<T>) => {
    const event = requestEvent({ url: 'https://app.example/api/x', cookies: id ? { '__Host-app-context': id } : {} });
    const result = await layer.withContext(event, (context) => action(context, event));
    id = event.cookieWrites.filter(({ name }) => name === '__Host-app-context').at(-1)?.value || id;
    return result;
  };
  await run(async (context) => {
    context.cookies = Object.fromEntries(['access', 'refresh', 'client'].map((name) => [prefix + name, { value: `${name}-1`, expiresAt: Date.now() + 300_000, path: '/' }]));
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
  });
  const { file } = await run((context, event) => session.call(event, context, path));
  const sent = fake.calls.filter((request) => new URL(request.url).pathname === path);
  assert.deepEqual(sent.map((request) => /access=([^;]+)/.exec(request.headers.get('cookie')!)![1]), ['access-1', 'a2']);
  // The browser works on while the file is under way, with the lock and with the renewed session.
  await run((context, event) => session.call(event, context, '/documents/1'));
  assert.include(fake.calls.at(-1)!.headers.get('cookie')!, 'a2');
  state.controller.enqueue(bytes.slice(100_000));
  state.controller.close();
  assert.isTrue(same(await bytesOf(file!.body), bytes));
  assert.lengthOf(fake.calls, 4, 'nothing was sent again');
});

test('a call that fails after the headers of its file lets the backend go', async () => {
  const sessionConfig = defineBffConfig(() => ({ ...settings, stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }), { sealedContext: true });
  const failures: Record<string, (context: KitContext<null>, broken: { store: boolean }) => void> = {
    'the context cannot be stored': (context, broken) => {
      context.backendCsrf = 'csrf-2';
      broken.store = true;
    },
    'the caller throws': () => {
      throw new Error('late');
    },
  };
  for (const [name, fail] of Object.entries(failures)) {
    const { state, body } = fed(randomBytes(10));
    const broken = { store: false };
    const memory = memoryContextStore();
    const store = { ...memory, write: (...given: Parameters<typeof memory.write>) => (broken.store ? Promise.reject(new Error('disk full')) : memory.write(...given)) };
    const layer = createContextLayer({ config: sessionConfig, store });
    const seen: string[] = [];
    const session = createSession({ layer, transport: { config: sessionConfig, send: fakeSend([new Response(body)]).send, routes, observe: ({ outcome }) => void seen.push(outcome) } });
    const event = requestEvent({ url: 'https://app.example/api/x' });
    let failed = false;
    await layer
      .withContext(event, async (context) => {
        context.cookies = { [`${prefix}client`]: { value: 'binding-1', path: '/' } };
        context.backendCsrf = 'csrf-1';
        context.backendCsrfAt = Date.now();
        const answer = fileResponse(await session.call(event, context, path));
        assert.deepEqual(seen, [], 'the file is under way');
        fail(context, broken);
        return answer;
      })
      .catch(() => (failed = true));
    assert.isTrue(failed, name);
    assert.deepEqual([state.cancelled, seen], [1, ['aborted']], name);
  }
});
