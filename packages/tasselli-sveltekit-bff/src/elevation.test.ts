import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation, elevation, proofHeader, type ElevationOptions } from './elevation.ts';
import { AppError } from '../../tasselli-bff/src/internal/app-error.ts';
import { createSession } from './session.ts';
import type { Dispatch, NotDispatched, Upstream } from './transport.ts';
import {
  fakeSend,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliSessionErrorResponse,
  tasselliSessionGrant,
  tasselliSessionInfo,
  tasselliSessionContext,
  tasselliSessionResponse,
  tasselliSuccessResponse,
  tasselliTestUserId,
  memoryContextStore,
  requestEvent,
} from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);
const prefix = '__Host-tasselli-';
const elevatePath = 'POST /auth/session/browser/elevate';

function setup(routes: Record<string, Handler[]>, extra: Partial<ElevationOptions<null>> = {}, store = memoryContextStore(), timeoutMs?: number, dispatch?: (target: Upstream) => Dispatch) {
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const send = (event: Parameters<typeof fake.send>[0]) => {
    const target = fake.send(event);
    return dispatch ? { ...target, dispatch: dispatch(target) } : target;
  };
  const session = createSession({ layer, transport: { config, send, timeoutMs, routes: [{ method: 'PUT', path: /^\/settings$/ }, { method: 'POST', path: /^\/settings$/ }, { method: 'PUT', path: /^\/document$/, conditional: true }, { method: 'POST', path: /^\/protected$/, query: /^\?tenantId=[a-z0-9-]{1,40}$/ }] } });
  const steps = createElevation({ session, returnTarget: (view) => (/^[a-z/]{1,40}$/.test(view) ? view : undefined), ...extra });
  let id: string | undefined;
  const run = async <T>(action: (context: Ctx, event: ReturnType<typeof requestEvent>) => Promise<T>): Promise<T> => {
    const event = requestEvent({ url: 'https://app.example/api/x', cookies: id ? { '__Host-app-context': id } : {} });
    try {
      return await layer.withContext(event, (context) => action(context, event));
    } finally {
      const write = event.cookieWrites.filter((item) => item.name === '__Host-app-context').at(-1);
      if (write?.value) id = write.value;
    }
  };
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  // Another tab or process: the same browser id, its own layer and session, the same store.
  const tab = <T>(browser: string, action: (context: Ctx, event: ReturnType<typeof requestEvent>) => Promise<T>) => {
    const event = requestEvent({ url: 'https://app.example/api/x', cookies: { '__Host-app-context': browser } });
    return layer.withContext(event, (context) => action(context, event));
  };
  return { steps, run, tab, calls, requests: fake.calls, browserId: () => id };
}

function signedIn(context: Ctx, proof?: string) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', path: '/' },
    [`${prefix}client`]: { value: 'b1', path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
  context.bindingId = 'binding-b1';
  if (proof) context.stepUp = { token: proof, expiresAt: Date.now() + 60_000, binding: 'binding-b1' };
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

const window = (until = new Date(Date.now() + 300_000).toISOString()) => tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: until, elevatedAssurance: 3 }) });
const ok = () => tasselliSessionResponse({ saved: true });

test('a held proof opens the elevation window and the write goes without a proof', async () => {
  const until = new Date(Date.now() + 300_000).toISOString();
  const { steps, run, calls, requests } = setup({ [elevatePath]: [window(until)], 'PUT /settings': [ok()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const result = await steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT' });
    assert.deepEqual(result.data, { saved: true });
    assert.isUndefined(context.stepUp, 'the proof is spent');
    assert.strictEqual(context.elevatedUntil, Date.parse(until));
  });
  assert.deepEqual(calls(), [elevatePath, 'PUT /settings']);
  assert.deepEqual(await requests[0]!.json(), { proof: 'proof-1' });
  assert.strictEqual(requests[0]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.isNull(requests[1]!.headers.get('x-tasselli-step-up'), 'never also sent in the header');
});

test('an account change proof never opens a window: a plain write leaves it, an account change write sends it in the header', async () => {
  const { steps, run, calls, requests } = setup({ 'PUT /settings': [ok(), ok(), ok()], [elevatePath]: [window()] });
  await run(async (context, event) => {
    signedIn(context, 'change-proof');
    context.stepUp!.purpose = 'accountChange';
    await steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT' });
    assert.deepEqual([context.stepUp?.token, context.stepUp?.used, context.stepUp?.purpose], ['change-proof', undefined, 'accountChange'], 'left for its change');
    await steps.stepUpWrite(event, context, '/settings', { a: 2 }, { method: 'PUT', accountChange: true });
    assert.isTrue(context.stepUp?.used);
    // The same strategy opens a window with a plain proof, so the two writes above went without one by choice.
    signedIn(context, 'plain-proof');
    await steps.stepUpWrite(event, context, '/settings', { a: 3 }, { method: 'PUT' });
  });
  assert.deepEqual(calls(), ['PUT /settings', 'PUT /settings', elevatePath, 'PUT /settings']);
  assert.isNull(requests[0]!.headers.get('x-tasselli-step-up'));
  assert.strictEqual(requests[1]!.headers.get('x-tasselli-step-up'), 'change-proof');
  assert.deepEqual(await requests[2]!.json(), { proof: 'plain-proof' });
});

test('an account change proof the host refuses asks for a new one begun for the change; a plain proof refused asks a plain step-up', async () => {
  const invalid = () => tasselliErrorResponse('Authentication.InvalidProof', { status: 400 });
  const { steps, run } = setup({ 'POST /settings': [invalid(), invalid()] });
  await run(async (context, event) => {
    signedIn(context, 'change-proof');
    context.stepUp!.purpose = 'accountChange';
    const change = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, accountChange: true }));
    assert.deepEqual([change.code, change.status, change.params], ['Bff.StepUpRequired', 409, { purpose: 'accountChange' }]);
    assert.isUndefined(context.stepUp, 'the refused proof is dropped');
    signedIn(context, 'plain-proof');
    const plain = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, accountChange: true }));
    assert.deepEqual([plain.code, plain.status, plain.params], ['Bff.StepUpRequired', 409, undefined]);
    assert.isUndefined(context.stepUp, 'the plain proof is dropped');
  });
});

test('a missing proof refusal without a level names only the purpose', async () => {
  const { steps, run } = setup({ 'POST /settings': [tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4 })] });
  await run(async (context, event) => {
    signedIn(context);
    const refused = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, accountChange: true }));
    assert.deepEqual([refused.code, refused.params], ['Bff.StepUpRequired', { purpose: 'accountChange' }]);
  });
});

test('an account change write answers a missing proof as a step-up refusal with the purpose; any other write passes the code as it is', async () => {
  const refusal = () => tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level: 'phishingResistant', methods: ['passkey'] } });
  const { steps, run } = setup({ 'POST /settings': [refusal(), refusal()] });
  await run(async (context, event) => {
    signedIn(context);
    const change = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, accountChange: true }));
    assert.deepEqual([change.code, change.status, change.params], ['Bff.StepUpRequired', 409, { purpose: 'accountChange', level: 'phishingResistant', methods: 'passkey' }]);
    const plain = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true }));
    assert.deepEqual([plain.code, plain.status], ['Authentication.AccountChangeProofRequired', 401]);
  });
});

test('an access refusal at the elevation leaves the held proof unspent: the next write opens the window with it', async () => {
  for (const [code, status] of [['Authentication.AccessDenied', 403], ['Authentication.AccessPolicyUnavailable', 503]] as const) {
    const { steps, run, calls } = setup({ [elevatePath]: [tasselliSessionErrorResponse(code, { status }), window()], 'PUT /settings': [ok()] });
    const refused = await rejected(run(async (context, event) => {
      signedIn(context, 'proof-1');
      return steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT' });
    }));
    assert.deepEqual([refused.code, refused.status], [code, status]);
    await run(async (context) => {
      assert.deepEqual([context.stepUp?.token, context.stepUp?.used], ['proof-1', false], `${code}: the proof is still held and unspent`);
    });
    const result = await run((context, event) => steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT' }));
    assert.deepEqual(result.data, { saved: true });
    assert.deepEqual(calls(), [elevatePath, elevatePath, 'PUT /settings'], code);
  }
});

test('an access refusal of the write itself releases a proof sent in the header', async () => {
  const { steps, run, calls } = setup({ 'POST /settings': [tasselliSessionErrorResponse('Authentication.AccessDenied', { status: 403 }), ok()], [elevatePath]: [tasselliSessionErrorResponse('Authentication.ElevationUnavailable')] });
  const refused = await rejected(run(async (context, event) => {
    signedIn(context, 'proof-1');
    return steps.stepUpWrite(event, context, '/settings', {});
  }));
  assert.deepEqual([refused.code, refused.status], ['Authentication.AccessDenied', 403]);
  await run(async (context) => {
    assert.deepEqual([context.stepUp?.token, context.stepUp?.used], ['proof-1', false]);
  });
  assert.deepEqual(calls(), [elevatePath, 'POST /settings']);
});

test('ElevationUnavailable and 429 send the proof in the step-up header instead', async () => {
  for (const refusal of [tasselliSessionErrorResponse('Authentication.ElevationUnavailable'), new Response(null, { status: 429, headers: { 'retry-after': '5' } })]) {
    const { steps, run, calls, requests } = setup({ [elevatePath]: [refusal], 'POST /settings': [ok()] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      await steps.stepUpWrite(event, context, '/settings', {});
    });
    assert.deepEqual(calls(), [elevatePath, 'POST /settings']);
    assert.strictEqual(requests[1]!.headers.get('x-tasselli-step-up'), 'proof-1');
  }
});

test('a lost elevate answer is never resent: the state settles it, an open window lets the write go without a proof', async () => {
  const until = new Date(Date.now() + 120_000).toISOString();
  const open = tasselliSuccessResponse(tasselliAuthenticationState({ session: { elevation: { assurance: 'primary', method: 'primary', expiresAt: until } } }));
  const { steps, run, calls, requests } = setup({ [elevatePath]: [new Response(null, { status: 502 })], 'GET /auth/identity/state': [open], 'POST /settings': [ok()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {});
    assert.strictEqual(context.elevatedUntil, Date.parse(until));
    assert.isUndefined(context.stepUp);
  });
  assert.deepEqual(calls(), [elevatePath, 'GET /auth/identity/state', 'POST /settings']);
  assert.isNull(requests[2]!.headers.get('x-tasselli-step-up'));
});

test('a lost elevate answer without a window asks for a new step-up; an unreadable state passes the failure on', async () => {
  {
    const { steps, run, calls } = setup({ [elevatePath]: [new Response(null, { status: 502 })], 'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'settings/security' }));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
      assert.isUndefined(context.stepUp);
      assert.strictEqual(context.authReturn, 'settings/security');
      assert.approximately(context.authReturnExpiresAt!, Date.now() + 30 * 60_000, 1_000);
    });
    assert.deepEqual(calls(), [elevatePath, 'GET /auth/identity/state'], 'the proof went once');
  }
  {
    const { steps, run, calls, requests } = setup({
      [elevatePath]: [new Response(null, { status: 502 })],
      'GET /auth/identity/state': [new Response(null, { status: 503 })],
      'POST /settings': [tasselliSessionErrorResponse('Authentication.StepUpRequired', { status: 403 })],
    });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}));
      assert.deepEqual([error.code, error.status], ['Backend.RequestFailed', 502]);
      assert.deepEqual({ token: context.stepUp?.token, used: context.stepUp?.used }, { token: 'proof-1', used: true }, 'spent, never sent again');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    });
    assert.deepEqual(calls(), [elevatePath, 'GET /auth/identity/state', 'POST /settings']);
    assert.isNull(requests[2]!.headers.get('x-tasselli-step-up'), 'the next write carries no proof');
  }
});

const ambiguousExchanges: Array<{ failure: string; answer: Handler; timeoutMs?: number }> = [
  { failure: 'a generic fetch rejection', answer: () => Promise.reject(new TypeError('fetch failed')) },
  { failure: 'a reset', answer: () => Promise.reject(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })) },
  { failure: 'an abort after handoff', answer: async (request) => {
    await request.text();
    throw new DOMException('The send was aborted', 'AbortError');
  } },
  { failure: 'a timeout', answer: () => new Promise<Response>(() => undefined), timeoutMs: 100 },
  { failure: 'a lost response body', answer: () => new Response(new ReadableStream({
    pull(controller) { controller.error(new TypeError('connection lost')); },
  }), { headers: { 'content-type': 'application/json' } }) },
];

for (const { failure, answer, timeoutMs } of ambiguousExchanges) {
  test(`${failure} never resends an elevation proof`, async () => {
    const { steps, run, calls } = setup({
      [elevatePath]: [answer],
      'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())],
    }, {}, undefined, timeoutMs);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
      assert.isUndefined(context.stepUp);
    });
    assert.deepEqual(calls(), [elevatePath, 'GET /auth/identity/state']);
  });
}

test('trusted non-dispatch retries a checkpointed proof once with the original request identity', async () => {
  const attempts: Request[] = [];
  const store = memoryContextStore();
  const { steps, run, calls } = setup({ [elevatePath]: [window()], 'POST /settings': [ok()] }, {}, store, undefined, (target) =>
    async (url, init, notDispatched) => {
      if (url.pathname !== '/auth/session/browser/elevate') return target.fetch(url, init);
      attempts.push(new Request(url, init));
      if (attempts.length === 1) {
        // Mutating the adapter's view cannot change the request the Kit presents a second time.
        url.pathname = '/elsewhere';
        (init.headers as Headers).set('traceparent', 'different');
        init.body = '{}';
        return notDispatched;
      }
      return target.fetch(url, init);
    },
  );
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {});
  });
  assert.deepEqual(calls(), [elevatePath, 'POST /settings']);
  assert.lengthOf(attempts, 2);
  const identity = async (request: Request) => [request.url, request.method, [...request.headers], await request.text(), request.redirect, request.cache];
  assert.deepEqual(await identity(attempts[0]!), await identity(attempts[1]!));
});

for (const change of ['none', 'binding', 'expiry', 'replacement'] as const) {
  test(`a trusted elevation refusal stops after the retry budget or a changed proof context (${change})`, async () => {
    let attempts = 0;
    let mutate = () => {};
    const { steps, run, calls } = setup({
      'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())],
    }, {}, undefined, undefined, (target) => (url, init, notDispatched) => {
      if (url.pathname !== '/auth/session/browser/elevate') return target.fetch(url, init);
      attempts++;
      mutate();
      return notDispatched;
    });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      mutate = () => {
        assert.isTrue(context.stepUp?.used);
        if (change === 'binding') context.bindingId = 'binding-b2';
        if (change === 'expiry') context.stepUp!.expiresAt = Date.now() - 1;
        if (change === 'replacement') context.stepUp = { ...context.stepUp! };
      };
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    });
    const retry = change === 'none';
    assert.equal(attempts, retry ? 2 : 1);
    assert.deepEqual(calls(), retry ? ['GET /auth/identity/state'] : []);
  });
}

test('an earlier dispatch token cannot authorize the first elevation attempt to retry', async () => {
  let stale: NotDispatched | undefined;
  let attempts = 0;
  const { steps, run, calls } = setup({
    'POST /settings': [ok()],
    'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())],
  }, {}, undefined, undefined, (target) => (url, init, notDispatched) => {
    if (url.pathname === '/settings') stale = notDispatched;
    if (url.pathname === '/auth/session/browser/elevate') {
      attempts++;
      return stale!;
    }
    return target.fetch(url, init);
  });
  await run(async (context, event) => {
    signedIn(context);
    await steps.stepUpWrite(event, context, '/settings', {});
  });
  assert.isDefined(stale);
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.equal(attempts, 1);
  assert.deepEqual(calls(), ['POST /settings', 'GET /auth/identity/state']);
});

for (const forged of ['throw', 'object', 'symbol', 'status'] as const) {
  test(`only the returned attempt token can authorize retry (${forged})`, async () => {
    let attempts = 0;
    const { steps, run, calls } = setup({
      'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())],
    }, {}, undefined, undefined, (target) => (url, init, notDispatched) => {
      if (url.pathname !== '/auth/session/browser/elevate') return target.fetch(url, init);
      attempts++;
      if (forged === 'throw') throw Object.assign(new Error('not dispatched', { cause: notDispatched }), { name: 'NotDispatched', notDispatched });
      if (forged === 'object') return { kind: 'not-dispatched', token: notDispatched } as unknown as NotDispatched;
      if (forged === 'symbol') return Symbol('notDispatched') as NotDispatched;
      return Response.json({ code: 'Bff.NotDispatched', notDispatched: true }, { status: 503, headers: { 'x-not-dispatched': 'true' } });
    });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    });
    assert.equal(attempts, 1);
    assert.deepEqual(calls(), ['GET /auth/identity/state']);
  });
}

for (const outcome of ['invalid proof', 'lost answer'] as const) {
  test(`the second elevation attempt keeps existing handling for ${outcome}`, async () => {
    let attempts = 0;
    const invalid = outcome === 'invalid proof';
    const { steps, run, calls } = setup({
      [elevatePath]: [invalid ? tasselliSessionErrorResponse('Authentication.InvalidProof') : () => { throw new TypeError('fetch failed'); }],
      'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())],
    }, {}, undefined, undefined, (target) => (url, init, notDispatched) => {
      if (url.pathname === '/auth/session/browser/elevate' && ++attempts === 1) return notDispatched;
      return target.fetch(url, init);
    });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { keepInvalidElevationProof: true }));
      assert.deepEqual([error.code, error.status], invalid ? ['Authentication.InvalidProof', 400] : ['Bff.StepUpRequired', 409]);
      assert.isUndefined(context.stepUp);
    });
    assert.equal(attempts, 2);
    assert.deepEqual(calls(), invalid ? [elevatePath] : [elevatePath, 'GET /auth/identity/state']);
  });
}

test('a lapsed session during the elevate exchange is refreshed, and the proof is not sent again', async () => {
  const { steps, run, calls } = setup({
    [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.isUndefined(context.stepUp);
  });
  assert.deepEqual(calls(), [elevatePath, 'POST /auth/session/browser/refresh']);
});

test('a CSRF rejection of a proof write rebinds, and the proof is not sent again', async () => {
  const { steps, run, calls, requests } = setup(
    {
      'POST /settings': [tasselliSessionErrorResponse('Authentication.CsrfRejected', { status: 403 })],
      'GET /auth/session/browser/context': [tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-2' }))],
    },
    { strategy: proofHeader() },
  );
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.strictEqual(context.backendCsrf, 'csrf-2');
  });
  assert.deepEqual(calls(), ['POST /settings', 'GET /auth/session/browser/context']);
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
});

test('a binding that changes before the send keeps the proof home: nothing is written', async () => {
  const { steps, run, calls } = setup(
    {
      'GET /auth/session/browser/context': [tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-2' }), { cookies: [tasselliCookie(`${prefix}client`, 'b2', { maxAge: 86_400 })] })],
      'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
    },
    { strategy: proofHeader() },
  );
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    // The access token is about to lapse and the CSRF token is gone: the refresh first binds again, to a new client.
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 1_000;
    delete context.backendCsrf;
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.notStrictEqual(context.bindingId, 'binding-b1');
  });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/session/browser/refresh']);
});

test('a proof held under another binding is never sent', async () => {
  const { steps, run, calls } = setup({}, { strategy: proofHeader() });
  await run(async (context, event) => {
    signedIn(context);
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: 'an-earlier-binding' };
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.isUndefined(context.stepUp);
  });
  assert.deepEqual(calls(), []);
});

test('holdProof records the binding the proof was issued under', async () => {
  const { steps, run } = setup({});
  await run(async (context, event) => {
    signedIn(context);
    steps.holdProof(context, { proof: 'p' }, event);
    assert.strictEqual(context.stepUp!.binding, 'binding-b1');
  });
});

test('a refused proof is dropped; a restricted session keeps it unspent; other answers reach the caller', async () => {
  {
    const { steps, run } = setup({ [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidProof')] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
      assert.isUndefined(context.stepUp);
    });
  }
  {
    const { steps, run, calls } = setup({ [elevatePath]: [tasselliSessionErrorResponse('Authentication.SessionRestricted')] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Authentication.SessionRestricted');
      assert.deepEqual({ token: context.stepUp?.token, used: context.stepUp?.used }, { token: 'proof-1', used: false });
    });
    assert.deepEqual(calls(), [elevatePath]);
  }
  {
    const { steps, run } = setup({ [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidInput')] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Authentication.InvalidInput');
      assert.isUndefined(context.stepUp);
    });
  }
});

test('a write refused under a window it just opened sends the next proof in the header', async () => {
  const { steps, run, calls, requests } = setup({
    [elevatePath]: [window()],
    'POST /settings': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 }), ok()],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'settings' }));
    assert.strictEqual(error.code, 'Bff.StepUpRequired');
    assert.isAbove(context.freshProof!, Date.now());
    assert.strictEqual(context.authReturn, 'settings');
    context.stepUp = { token: 'proof-2', expiresAt: Date.now() + 60_000, binding: context.bindingId ?? null };
    await steps.stepUpWrite(event, context, '/settings', {});
    assert.isUndefined(context.freshProof, 'spent by the write that used it');
    assert.isUndefined(context.authReturn, 'a write that succeeds clears the return target');
  });
  assert.deepEqual(calls(), [elevatePath, 'POST /settings', 'POST /settings']);
  assert.strictEqual(requests[2]!.headers.get('x-tasselli-step-up'), 'proof-2');
});

test('ReauthenticationRequired under an open window also marks the next proof for the header', async () => {
  const { steps, run } = setup({ 'POST /settings': [tasselliErrorResponse('Authentication.ReauthenticationRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context);
    context.elevatedUntil = Date.now() + 60_000;
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.isAbove(context.freshProof!, Date.now());
  });
});

test('MfaLoginRequired passes through: a step-up cannot fix it', async () => {
  const { steps, run } = setup({ 'POST /settings': [tasselliErrorResponse('Authentication.MfaLoginRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, returnView: 'settings' }));
    assert.strictEqual(error.code, 'Authentication.MfaLoginRequired');
    assert.isUndefined(context.authReturn);
  });
});

test('a step-up write carries its query on the write and its repeat, never on the elevation exchange', async () => {
  const search = (request: Request) => new URL(request.url).search;
  // Through the window: the exchange goes bare, the write with its query.
  const windowed = setup({ [elevatePath]: [window()], 'POST /protected': [ok()] });
  await windowed.run(async (context, event) => {
    signedIn(context, 'proof-1');
    await windowed.steps.stepUpWrite(event, context, '/protected', {}, { query: '?tenantId=north-1' });
  });
  assert.deepEqual(windowed.calls(), [elevatePath, 'POST /protected']);
  assert.deepEqual(windowed.requests.map(search), ['', '?tenantId=north-1']);
  // The proof in the header (a fresh write).
  const header = setup({ 'POST /protected': [ok()] });
  await header.run(async (context, event) => {
    signedIn(context, 'proof-1');
    await header.steps.stepUpWrite(event, context, '/protected', {}, { fresh: true, query: '?tenantId=north-1' });
  });
  assert.strictEqual(header.requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
  assert.strictEqual(search(header.requests[0]!), '?tenantId=north-1');
  // Under an open window with no proof, a lapsed session is renewed and the write repeated with the same query.
  const lapsed = setup({
    'POST /protected': [tasselliSessionErrorResponse('Authentication.InvalidSession'), ok()],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: 'b1' }) })],
  });
  await lapsed.run(async (context, event) => {
    signedIn(context);
    context.elevatedUntil = Date.now() + 300_000;
    await lapsed.steps.stepUpWrite(event, context, '/protected', {}, { query: '?tenantId=north-1' });
  });
  assert.deepEqual(lapsed.calls(), ['POST /protected', 'POST /auth/session/browser/refresh', 'POST /protected']);
  assert.deepEqual([search(lapsed.requests[0]!), search(lapsed.requests[2]!)], ['?tenantId=north-1', '?tenantId=north-1']);
});

test('a step-up write query the route or the transport refuses sends nothing, and a malformed one keeps the proof unspent', async () => {
  const { steps, run, calls } = setup({});
  for (const query of ['tenantId=x', '?tenantId=a b', '?tenantId=x#y', 7 as unknown as string]) {
    const error = await rejected(run(async (context, event) => {
      signedIn(context, 'proof-1');
      return steps.stepUpWrite(event, context, '/protected', {}, { fresh: true, query });
    }));
    assert.deepEqual([error.code, error.status], ['Bff.RouteRejected', 404], String(query));
    await run(async (context) => assert.deepEqual([context.stepUp?.token, context.stepUp?.used], ['proof-1', undefined]));
  }
  const unmatched = await rejected(run(async (context, event) => {
    signedIn(context, 'proof-1');
    return steps.stepUpWrite(event, context, '/protected', {}, { fresh: true, query: '?other=1' });
  }));
  assert.deepEqual([unmatched.code, unmatched.status], ['Bff.RouteRejected', 404]);
  assert.deepEqual(calls(), []);
});

test('a step-up write carries its precondition on the write and its repeat, never on the elevation exchange', async () => {
  const { steps, run, calls, requests } = setup({
    [elevatePath]: [window()],
    'PUT /document': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }), ok()],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies() })],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/document', { a: 1 }, { method: 'PUT', ifMatch: '"v1"' });
  });
  assert.deepEqual(calls(), [elevatePath, 'PUT /document', 'POST /auth/session/browser/refresh', 'PUT /document']);
  assert.deepEqual(requests.map((request) => request.headers.get('if-match')), [null, '"v1"', null, '"v1"']);
});

test('a step-up write whose tag the route does not declare is never sent, and its proof stays usable', async () => {
  const { steps, run, requests } = setup({ 'PUT /settings': [ok()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const write = (extra: { ifMatch?: string }) => steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT', fresh: true, ...extra });
    for (let attempt = 0; attempt < 2; attempt++) {
      const refused = await rejected(write({ ifMatch: '"v1"' }));
      assert.deepEqual([refused.code, refused.status, context.stepUp?.used, requests.length], ['Bff.InvalidConfiguration', 503, false, 0]);
    }
    await write({});
  });
  assert.deepEqual(requests.map((request) => request.headers.get('x-tasselli-step-up')), ['proof-1']);

  // Without `fresh` the proof opened a window first: that exchange went out, only the write did not.
  const opened = setup({ [elevatePath]: [window()] });
  await opened.run(async (context, event) => {
    signedIn(context, 'proof-1');
    const refused = await rejected(opened.steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT', ifMatch: '"v1"' }));
    assert.deepEqual([refused.code, context.stepUp, (context.elevatedUntil ?? 0) > Date.now()], ['Bff.InvalidConfiguration', undefined, true]);
  });
  assert.deepEqual(opened.calls(), [elevatePath]);
});

test('a step-up write whose key must travel sends nothing to a route that is not idempotent', async () => {
  const { steps, run, requests } = setup({ 'PUT /settings': [ok()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const write = (extra: { requireIdempotent?: boolean }) => steps.stepUpWrite(event, context, '/settings', { a: 1 }, { method: 'PUT', fresh: true, idempotencyKey: 'k'.repeat(24), ...extra });
    const refused = await rejected(write({ requireIdempotent: true }));
    assert.deepEqual([refused.code, refused.status, requests.length, context.stepUp?.used], ['Bff.InvalidConfiguration', 503, 0, false]);
    await write({});
    assert.isNull(requests[0]!.headers.get('idempotency-key'), 'without it the key is left out, as before');
    assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1', 'the refused write spent no proof');
  });
});

test('a 412 of a step-up write passes with its code and the proof that went out is not sent again; a malformed tag leaves it unspent', async () => {
  const { steps, run, requests } = setup({ 'PUT /document': [new Response(null, { status: 412 }), tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const write = (ifMatch: string) => rejected(steps.stepUpWrite(event, context, '/document', { a: 1 }, { method: 'PUT', fresh: true, ifMatch }));
    for (const tag of ['v1', 'W/"v1"', '*']) assert.deepEqual([(await write(tag)).code, context.stepUp?.used], ['Bff.InvalidInput', undefined], tag);
    const moved = await write('"v1"');
    assert.deepEqual([moved.code, moved.status, context.stepUp?.used], ['Backend.RequestFailed', 412, true]);
    assert.isDefined(context.cookies[`${prefix}access`], 'the session goes on');
    assert.strictEqual((await write('"v2"')).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(requests.map((request) => request.headers.get('x-tasselli-step-up')), ['proof-1', null]);
});

test('fresh writes send the proof in the header; without a header they fail closed and send nothing', async () => {
  const { steps, run, requests } = setup({ 'POST /settings': [ok()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, idempotencyKey: 'k'.repeat(16) });
  });
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');

  const closed = setup({}, { strategy: elevation({ header: null }) });
  await closed.run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(closed.steps.stepUpWrite(event, context, '/settings', {}, { fresh: true }));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidConfiguration', 503]);
  });
  assert.deepEqual(closed.calls(), []);
});

test('keepInvalidProof passes the definitive refusal of a proof sent in the header, dropped all the same; every other refusal stays StepUpRequired', async () => {
  const refused = () => tasselliErrorResponse('Authentication.InvalidProof', { status: 400 });
  {
    const { steps, run, calls, requests } = setup({ 'POST /settings': [refused(), tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, keepInvalidProof: true, returnView: '/security' }));
      assert.deepEqual([error.code, error.status, error.source], ['Authentication.InvalidProof', 400, 'backend']);
      assert.isUndefined(context.stepUp, 'the refused proof is dropped');
      assert.strictEqual(context.authReturn, '/security', 'the return target is kept as for any refusal');
      const again = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, keepInvalidProof: true }));
      assert.deepEqual([again.code, again.status], ['Bff.StepUpRequired', 409], 'the retry needs a fresh step-up');
    });
    assert.deepEqual(calls(), ['POST /settings', 'POST /settings']);
    assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
    assert.isNull(requests[1]!.headers.get('x-tasselli-step-up'), 'the refused proof is never sent again');
  }
  {
    const { steps, run } = setup({ 'POST /settings': [refused()] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true }));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409], 'off by default');
      assert.isUndefined(context.stepUp);
    });
  }
  {
    const { steps, run, requests } = setup({ 'POST /settings': [refused()] });
    await run(async (context, event) => {
      signedIn(context);
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, keepInvalidProof: true }));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409], 'no proof was sent: a fresh step-up is needed');
    });
    assert.isNull(requests[0]!.headers.get('x-tasselli-step-up'));
  }
  for (const [answer, reason] of [
    [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 }), 'Authentication.StepUpRequired'],
    [tasselliErrorResponse('Authentication.ReauthenticationRequired', { status: 401 }), 'Authentication.ReauthenticationRequired'],
    [tasselliErrorResponse('Authentication.InvalidProof', { status: 409 }), undefined],
  ] as const) {
    const { steps, run } = setup({ 'POST /settings': [answer] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, keepInvalidProof: true }));
      assert.deepEqual([error.code, error.status, error.params], ['Bff.StepUpRequired', 409, reason ? { reason } : undefined]);
      assert.isUndefined(context.stepUp);
    });
  }
  {
    const { steps, run, calls } = setup({ [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidProof')] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { keepInvalidProof: true }));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409], 'a refused elevate is not a header proof');
      assert.isUndefined(context.stepUp);
    });
    assert.deepEqual(calls(), [elevatePath]);
  }
});

test('only the elevation opt-in keeps a definitive exchange refusal and drops the local window', async () => {
  for (const status of [400, 409]) {
    for (const keepInvalidElevationProof of [true, false]) {
      const { steps, run, calls } = setup({
        [elevatePath]: [tasselliErrorResponse('Authentication.InvalidProof', { status })],
        'POST /settings': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })],
      });
      const keeps = status === 400 && keepInvalidElevationProof;
      const until = Date.now() + 60_000;
      await run(async (context, event) => {
        signedIn(context, 'proof-1');
        context.elevatedUntil = until;
        const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { keepInvalidElevationProof, returnView: '/security' }));
        assert.deepEqual([error.code, error.status, error.source], keeps ? ['Authentication.InvalidProof', 400, 'backend'] : ['Bff.StepUpRequired', 409, 'bff']);
        assert.isUndefined(context.stepUp);
        assert.strictEqual(context.elevatedUntil, keeps ? undefined : until);
        assert.strictEqual(context.authReturn, '/security');
      });
      assert.deepEqual(calls(), [elevatePath]);
      await run(async (context, event) => {
        assert.isUndefined(context.stepUp);
        assert.strictEqual(context.elevatedUntil, keeps ? undefined : until);
        await rejected(steps.stepUpWrite(event, context, '/settings', {}, { keepInvalidElevationProof }));
      });
      assert.deepEqual(calls(), [elevatePath, 'POST /settings']);
    }
  }
});

test('the elevation opt-in leaves header proofs and post-exchange refusals under their existing policy', async () => {
  const refusal = () => tasselliErrorResponse('Authentication.InvalidProof', { status: 400 });
  for (const fresh of [true, false]) {
    const { steps, run, calls } = setup({ [elevatePath]: [window()], 'POST /settings': [refusal()] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh, keepInvalidElevationProof: true }));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
      assert.isUndefined(context.stepUp);
    });
    assert.deepEqual(calls(), fresh ? ['POST /settings'] : [elevatePath, 'POST /settings']);
  }
});

test('proofHeader sends a held proof in its header and opens no window; the header is renamable', async () => {
  const { steps, run, calls, requests } = setup({ 'POST /settings': [ok(), ok()] }, { strategy: proofHeader({ header: 'X-Acme-Proof' }) });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {});
    await steps.stepUpWrite(event, context, '/settings', {});
  });
  assert.deepEqual(calls(), ['POST /settings', 'POST /settings']);
  assert.strictEqual(requests[0]!.headers.get('x-acme-proof'), 'proof-1');
  assert.isNull(requests[1]!.headers.get('x-acme-proof'), 'a proof is sent once');
  assert.throws(() => proofHeader({ header: 'bad header' }), /header name/);
});

test('a proof is marked used before the send and never sent again after a failure', async () => {
  const { steps, run, requests } = setup({ 'POST /settings': [new Response(null, { status: 503 }), tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] }, { strategy: proofHeader() });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).status, 503);
    assert.isTrue(context.stepUp?.used);
  });
  await run(async (context, event) => {
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
  assert.isNull(requests[1]!.headers.get('x-tasselli-step-up'));
});

test('a lapsed session is refreshed, and a proof write is not repeated: the person verifies again', async () => {
  const { steps, run, calls, requests } = setup(
    {
      'POST /settings': [tasselliSessionErrorResponse('Authentication.InvalidSession')],
      'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
    },
    { strategy: proofHeader() },
  );
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.isUndefined(context.stepUp);
  });
  assert.deepEqual(calls(), ['POST /settings', 'POST /auth/session/browser/refresh']);
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
});

test('holdProof keeps a proof for at most the proof lifetime and rejects malformed ones', async () => {
  const { steps, run } = setup({});
  await run(async (context) => {
    steps.holdProof(context, { proof: 'p', expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    assert.isAtMost(context.stepUp!.expiresAt, Date.now() + 60_000);
    steps.holdProof(context, { proof: 'q', expiresAt: new Date(Date.now() + 10_000).toISOString() });
    assert.isAtMost(context.stepUp!.expiresAt, Date.now() + 10_000);
    for (const bad of [{ proof: '' }, { proof: 'x'.repeat(129) }, { proof: 'p', expiresAt: 'soon' }, { proof: 1 }]) {
      assert.throws(() => steps.holdProof(context, bad), AppError);
    }
  });
});

test('an invalid return view keeps no return target; a missing returnTarget is a programming error', async () => {
  const { steps, run } = setup({ 'POST /settings': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context);
    await rejected(steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'https://evil.example' }));
    assert.isUndefined(context.authReturn);
  });
  const bare = setup({ 'POST /settings': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] }, { returnTarget: undefined });
  await bare.run(async (context, event) => {
    signedIn(context);
    try {
      await bare.steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'settings' });
      assert.fail('expected a TypeError');
    } catch (error) {
      assert.instanceOf(error, TypeError);
    }
  });
});

test('a proof survives a refresh before /elevate; a restricted session then keeps it unspent', async () => {
  const { steps, run, calls } = setup({
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: 'b1-rewritten' }) })],
    [elevatePath]: [tasselliSessionErrorResponse('Authentication.SessionRestricted')],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 5_000;
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Authentication.SessionRestricted');
    assert.deepEqual({ token: context.stepUp?.token, used: context.stepUp?.used }, { token: 'proof-1', used: false });
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh', elevatePath]);
});

test('an elevate answer the Kit rejects after the backend redeemed the proof is not retried', async () => {
  const { steps, run, calls } = setup({ [elevatePath]: [tasselliSessionResponse({ session: tasselliSessionInfo({ elevatedUntil: null }) })] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.InvalidBackendResponse');
    assert.isTrue(context.stepUp?.used);
  });
  assert.deepEqual(calls(), [elevatePath]);
});

test('revokeSession sends a held proof in the header for another session and signs out the current one without it', async () => {
  const other = '3d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a';
  const current = (tasselliAuthenticationState() as { session: { id: string } }).session.id;
  const { steps, run, calls, requests } = setup({
    'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState()), tasselliSuccessResponse(tasselliAuthenticationState())],
    [`POST /auth/session/browser/revoke/${other}`]: [tasselliSessionResponse(null)],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null)],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.deepEqual(await steps.revokeSession(event, context, other), { signedOut: false });
    assert.property(context.cookies, `${prefix}access`);
    context.stepUp = { token: 'proof-2', expiresAt: Date.now() + 60_000, binding: context.bindingId ?? null };
    assert.deepEqual(await steps.revokeSession(event, context, current), { signedOut: true });
    assert.deepEqual(context.cookies, {});
  });
  assert.deepEqual(calls(), ['GET /auth/identity/state', `POST /auth/session/browser/revoke/${other}`, 'GET /auth/identity/state', 'POST /auth/session/browser/logout']);
  assert.strictEqual(requests[1]!.headers.get('x-tasselli-step-up'), 'proof-1');
  assert.isNull(requests[1]!.headers.get('content-type'), 'no body');
  assert.isNull(requests[3]!.headers.get('x-tasselli-step-up'), 'signing out spends no proof');
});

test('revokeAll sends a held proof once in the header and forgets this session; revokeOthers keeps it', async () => {
  const { steps, run, calls, requests } = setup({
    'POST /auth/session/browser/revoke-others': [tasselliSessionResponse(null)],
    'POST /auth/session/browser/revoke-all': [tasselliSessionResponse(null)],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.revokeOthers(event, context);
    assert.property(context.cookies, `${prefix}access`);
    context.stepUp = { token: 'proof-2', expiresAt: Date.now() + 60_000, binding: context.bindingId ?? null };
    await steps.revokeAll(event, context);
    assert.deepEqual(context.cookies, {});
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/revoke-others', 'POST /auth/session/browser/revoke-all']);
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
  assert.strictEqual(requests[1]!.headers.get('x-tasselli-step-up'), 'proof-2');
  assert.isNull(requests[1]!.headers.get('content-type'), 'no body');
});

test('two processes racing for one held proof: exactly one request carries it', async () => {
  for (const order of ['after-send', 'together'] as const) {
    const store = memoryContextStore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let arrived!: () => void;
    const inFlight = new Promise<void>((resolve) => (arrived = resolve));
    // The backend admits a write with the proof and asks for a step-up without one.
    const backend = async (request: Request) => {
      if (request.headers.get('x-tasselli-step-up') !== 'proof-1') return tasselliSessionErrorResponse('Authentication.StepUpRequired', { status: 403 });
      arrived();
      await gate;
      return ok();
    };
    const a = setup({ 'POST /settings': [backend, backend] }, { strategy: proofHeader() }, store);
    const b = setup({ 'POST /settings': [backend, backend] }, { strategy: proofHeader() }, store);
    await a.run(async (context) => signedIn(context, 'proof-1'));
    const browser = a.browserId()!;
    const first = a.tab(browser, (context, event) => a.steps.stepUpWrite(event, context, '/settings', {}));
    if (order === 'after-send') await inFlight;
    const second = b.tab(browser, (context, event) => b.steps.stepUpWrite(event, context, '/settings', {})).catch((error: unknown) => error);
    if (order === 'together') await Promise.race([inFlight, second]);
    release();
    const results = await Promise.all([first.catch((error: unknown) => error), second]);
    const sent = [...a.requests, ...b.requests].filter((request) => new URL(request.url).pathname === '/settings');
    assert.strictEqual(sent.filter((request) => request.headers.get('x-tasselli-step-up') === 'proof-1').length, 1, order);
    // The loser either saw the proof spent (and the backend asked for a step-up) or lost the store write before sending.
    const failed = results.filter((result): result is AppError => result instanceof AppError);
    assert.strictEqual(failed.length, 1, order);
    assert.include(['Bff.StepUpRequired', 'Bff.ContextConflict'], failed[0]!.code, order);
  }
});

test('a held dispatch keeps the checkpointed elevation proof away from another process', async () => {
  const store = memoryContextStore();
  let arrived!: () => void;
  const inFlight = new Promise<void>((resolve) => { arrived = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let attempts = 0;
  const dispatch = (target: Upstream): Dispatch => async (url, init, notDispatched) => {
    if (url.pathname !== '/auth/session/browser/elevate') return target.fetch(url, init);
    if (++attempts === 1) {
      arrived();
      await gate;
      return notDispatched;
    }
    return target.fetch(url, init);
  };
  const a = setup({ [elevatePath]: [window()], 'POST /settings': [ok()] }, {}, store, undefined, dispatch);
  const b = setup({
    [elevatePath]: [window()],
    'POST /settings': [tasselliSessionErrorResponse('Authentication.MfaLoginRequired', { status: 403 })],
  }, {}, store, undefined, dispatch);
  await a.run(async (context) => signedIn(context, 'proof-1'));
  const browser = a.browserId()!;
  const first = a.tab(browser, (context, event) => a.steps.stepUpWrite(event, context, '/settings', {}));
  // Also settle when the baseline ignores dispatch and completes before the gate is entered.
  await Promise.race([inFlight, first]);
  const second = await b.tab(browser, (context, event) => b.steps.stepUpWrite(event, context, '/settings', {})).catch((error: unknown) => error);
  release();
  await first;
  assert.instanceOf(second, AppError);
  assert.strictEqual((second as AppError).code, 'Authentication.MfaLoginRequired');
  assert.equal(attempts, 2);
  assert.deepEqual([...a.calls(), ...b.calls()].filter((call) => call === elevatePath), [elevatePath]);
});

test('local non-dispatch never retries an ordinary or header-proof write', async () => {
  for (const proof of [undefined, 'proof-1']) {
    let attempts = 0;
    const { steps, run, calls } = setup({}, { strategy: proofHeader() }, undefined, undefined, () => (_url, _init, notDispatched) => {
      attempts++;
      return notDispatched;
    });
    await run(async (context, event) => {
      signedIn(context, proof);
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.BackendUnavailable');
    });
    assert.equal(attempts, 1);
    assert.deepEqual(calls(), []);
  }
});

const replayOn = { proofLifetimeMs: 60_000, replayElevation: 'same-proof' } as const;
const statePath = 'GET /auth/identity/state';
const approvalPath = 'POST /settings';
const noWindow = () => tasselliSuccessResponse(tasselliAuthenticationState());
const loss = () => { throw new TypeError('connection lost'); };
const openWindow = () => tasselliSuccessResponse(tasselliAuthenticationState({
  session: { elevation: { assurance: 'primary', method: 'primary', expiresAt: new Date(Date.now() + 60_000).toISOString() } },
}));

for (const [name, answer, timeoutMs] of [
  ...ambiguousExchanges.map(({ failure, answer, timeoutMs }) => [failure, answer, timeoutMs] as const),
  ['backend 5xx', () => new Response(null, { status: 503 }), undefined] as const,
]) {
  test(`opt-in replays a held proof after ${name} and authenticated state with no window`, async () => {
    const { steps, run, calls, requests } = setup({
      [elevatePath]: [answer, window()], [statePath]: [noWindow()], [approvalPath]: [ok()],
    }, replayOn, undefined, timeoutMs);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      await steps.stepUpWrite(event, context, '/settings', {});
      assert.isUndefined(context.stepUp);
    });
    assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, approvalPath]);
    assert.deepEqual(await Promise.all([requests[0]!.text(), requests[2]!.text()]), ['{"proof":"proof-1"}', '{"proof":"proof-1"}']);
    assert.isNull(requests[3]!.headers.get('x-tasselli-step-up'));
  });
}

test('the replay uses credentials and CSRF refreshed by the state read', async () => {
  const refreshPath = 'POST /auth/session/browser/refresh';
  const { steps, run, calls, requests } = setup({
    [elevatePath]: [loss, window()],
    [statePath]: [tasselliSessionErrorResponse('Authentication.InvalidSession'), noWindow()],
    [refreshPath]: [tasselliSessionResponse({ ...tasselliSessionGrant(), csrfToken: 'csrf-2' }, {
      cookies: tasselliGrantCookies({ access: 'a2', client: 'b2' }),
    })],
    [approvalPath]: [ok()],
  }, replayOn);
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {});
  });
  assert.deepEqual(calls(), [elevatePath, statePath, refreshPath, statePath, elevatePath, approvalPath]);
  const [first, replay] = [requests[0]!, requests[4]!];
  assert.equal(await first.text(), await replay.text());
  assert.include(first.headers.get('cookie'), 'access=a1');
  assert.include(replay.headers.get('cookie'), 'access=a2');
  assert.include(replay.headers.get('cookie'), 'client=b2');
  assert.equal(first.headers.get('x-session-csrf'), 'csrf-1');
  assert.equal(replay.headers.get('x-session-csrf'), 'csrf-2');
});

for (const [name, mutate] of [
  ['object identity', (c: Ctx) => { c.stepUp = { ...c.stepUp! }; }],
  ['used flag', (c: Ctx) => { c.stepUp!.used = false; }],
  ['token', (c: Ctx) => { c.stepUp!.token = 'proof-2'; }],
  ['held binding', (c: Ctx) => { c.stepUp!.binding = 'another-binding'; }],
  ['active binding', (c: Ctx) => { c.bindingId = 'another-binding'; }],
  ['original expiry', (c: Ctx) => { c.stepUp!.expiresAt++; }],
  ['elapsed time', (c: Ctx) => { const expiry = c.stepUp!.expiresAt; Date.now = () => expiry; }],
] as const) {
  test(`the replay rejects a changed ${name}`, async () => {
    const now = Date.now;
    let active: Ctx;
    const { steps, run, calls } = setup({
      [elevatePath]: [loss],
      [statePath]: [() => { mutate(active); return noWindow(); }],
    }, replayOn);
    try {
      await run(async (context, event) => {
        active = context;
        signedIn(context, 'proof-1');
        assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
      });
    } finally {
      Date.now = now;
    }
    assert.deepEqual(calls(), [elevatePath, statePath]);
  });
}

test('the proof is checked again after credentials are prepared for the replay', async () => {
  let active: Ctx;
  const contextPath = 'GET /auth/session/browser/context';
  const { steps, run, calls } = setup({
    [elevatePath]: [loss],
    [statePath]: [() => { delete active.backendCsrf; return noWindow(); }],
    [contextPath]: [() => {
      active.stepUp!.token = 'proof-2';
      return tasselliSessionResponse(tasselliSessionContext());
    }],
  }, replayOn);
  await run(async (context, event) => {
    active = context;
    signedIn(context, 'proof-1');
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(calls(), [elevatePath, statePath, contextPath]);
});

const replayRefusals = [
  ['InvalidProof', () => tasselliSessionErrorResponse('Authentication.InvalidProof')],
  ['ElevationUnavailable', () => tasselliSessionErrorResponse('Authentication.ElevationUnavailable')],
  ['429', () => new Response(null, { status: 429 })],
  ['SessionRestricted', () => tasselliSessionErrorResponse('Authentication.SessionRestricted', { status: 403 })],
  ['StepUpRequired', () => tasselliSessionErrorResponse('Authentication.StepUpRequired', { status: 403 })],
  ['ReauthenticationRequired', () => tasselliSessionErrorResponse('Authentication.ReauthenticationRequired', { status: 403 })],
  ['5xx', () => new Response(null, { status: 500 })],
  ['another loss', loss],
] as const;

for (const [name, refusal] of replayRefusals) {
  test(`a replay answering ${name} is settled by state without spending or unspending the proof again`, async () => {
    for (const isOpen of [false, true]) {
      let active: Ctx;
      const { steps, run, calls, requests } = setup({
        [elevatePath]: [loss, refusal],
        [statePath]: [noWindow(), () => {
          assert.isTrue(active.stepUp?.used);
          return isOpen ? openWindow() : noWindow();
        }],
        [approvalPath]: isOpen ? [ok()] : [],
      }, replayOn);
      await run(async (context, event) => {
        active = context;
        signedIn(context, 'proof-1');
        const write = steps.stepUpWrite(event, context, '/settings', {}, { keepInvalidElevationProof: true, returnView: 'settings' });
        if (isOpen) await write;
        else {
          const unavailable = name === '5xx' || name === 'another loss';
          const error = await rejected(write);
          assert.deepEqual([error.code, error.status], unavailable ? ['Bff.BackendUnavailable', 503] : ['Bff.StepUpRequired', 409]);
          if (unavailable) {
            assert.isTrue(context.stepUp?.used);
            assert.isUndefined(context.authReturn);
            return;
          }
          assert.equal(context.authReturn, 'settings');
        }
        assert.isUndefined(context.stepUp);
      });
      assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, statePath, ...(isOpen ? [approvalPath] : [])]);
      if (isOpen) assert.isNull(requests.at(-1)!.headers.get('x-tasselli-step-up'));
    }
  });
}

const otherSubject = '8f0c1e2a-0000-4000-8000-000000000042';
const lapseRefreshPath = 'POST /auth/session/browser/refresh';

test('a second ambiguous outcome with a changed subject remains step-up required', async () => {
  const { steps, run, calls } = setup({
    [elevatePath]: [loss, loss],
    [statePath]: [noWindow(), tasselliSuccessResponse(tasselliAuthenticationState({ userId: otherSubject }))],
  }, replayOn);
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    context.subject = tasselliTestUserId;
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, statePath]);
});

for (const refusal of ['Authentication.InvalidSession', 'Authentication.CsrfRejected', 'Authentication.ClientRejected'] as const) {
  test(`the protected write following a lapse resend is sent only once on ${refusal}`, async () => {
    const { steps, run, calls, requests } = setup({
      [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidSession'), window()],
      [lapseRefreshPath]: [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies({ access: 'a2' }) })],
      [statePath]: [noWindow()],
      [approvalPath]: [tasselliSessionErrorResponse(refusal, { status: refusal === 'Authentication.InvalidSession' ? 401 : 403 })],
    }, replayOn);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      context.subject = tasselliTestUserId;
      assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, refusal);
    });
    assert.deepEqual(calls(), [elevatePath, lapseRefreshPath, statePath, elevatePath, approvalPath]);
    assert.equal(await requests[0]!.text(), await requests[3]!.text());
    assert.include(requests[3]!.headers.get('cookie'), 'access=a2');
    assert.equal(requests[3]!.headers.get('x-session-csrf'), 'csrf-2');
    assert.isNull(requests[4]!.headers.get('x-tasselli-step-up'));
  });
}

for (const fault of ['invalid grant', 'grant for another subject', 'unchanged credentials', 'unchanged access', 'changed binding', 'expired proof', 'changed proof', 'changed subject', 'changed session', 'unavailable state'] as const) {
  test(`lapse recovery refuses to resend after ${fault}`, async () => {
    let active: Ctx;
    const { steps, run, calls } = setup({
      [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidSession')],
      [lapseRefreshPath]: [() => {
        if (fault === 'changed binding') active.bindingId = 'other-binding';
        return tasselliSessionResponse(fault === 'invalid grant' ? {} : tasselliSessionGrant({
          session: fault === 'grant for another subject' ? { userId: otherSubject } : undefined,
        }), { cookies: fault === 'unchanged credentials' ? [] : tasselliGrantCookies(fault === 'unchanged access' ? { access: 'a1' } : {}) });
      }],
      [statePath]: [() => {
        if (fault === 'expired proof') active.stepUp!.expiresAt = Date.now() - 1;
        if (fault === 'changed proof') active.stepUp = { ...active.stepUp! };
        if (fault === 'unavailable state') return new Response(null, { status: 503 });
        return tasselliSuccessResponse(tasselliAuthenticationState({
          ...(fault === 'changed subject' && { userId: otherSubject }),
          ...(fault === 'changed session' && { session: { id: otherSubject } }),
        }));
      }],
    }, replayOn);
    await run(async (context, event) => {
      active = context;
      signedIn(context, 'proof-1');
      context.subject = tasselliTestUserId;
      assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    });
    const verifyGrant = ['expired proof', 'changed proof', 'changed subject', 'changed session', 'unavailable state'].includes(fault);
    assert.deepEqual(calls(), [elevatePath, lapseRefreshPath, ...(verifyGrant ? [statePath] : [])]);
  });
}

test('a lost lapse resend permits a state refresh without a third proof send', async () => {
  const { steps, run, calls } = setup({
    [elevatePath]: [tasselliSessionErrorResponse('Authentication.InvalidSession'), loss],
    [lapseRefreshPath]: [1, 2].map(() => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })),
    [statePath]: [noWindow(), tasselliSessionErrorResponse('Authentication.InvalidSession'), noWindow()],
  }, replayOn);
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    context.subject = tasselliTestUserId;
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(calls(), [elevatePath, lapseRefreshPath, statePath, elevatePath, statePath, lapseRefreshPath, statePath]);
});

for (const [name, refusal, recovery, response] of [
  ['lapse', () => tasselliSessionErrorResponse('Authentication.InvalidSession'), 'POST /auth/session/browser/refresh',
    () => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
  ['CSRF', () => tasselliSessionErrorResponse('Authentication.CsrfRejected', { status: 403 }), 'GET /auth/session/browser/context',
    () => tasselliSessionResponse(tasselliSessionContext())],
  ['binding', () => tasselliSessionErrorResponse('Authentication.ClientRejected', { status: 403 }), 'GET /auth/session/browser/context',
    () => tasselliSessionResponse(tasselliSessionContext())],
] as const) {
  test(`the replay never sends a third proof during ${name} recovery`, async () => {
    const { steps, run, calls } = setup({
      [elevatePath]: [loss, refusal], [statePath]: [noWindow(), noWindow()], [recovery]: [response],
    }, replayOn);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    });
    assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, recovery, statePath]);
  });
}

test('dispatch retry and elevation replay have separate budgets, and the protected write is sent once', async () => {
  let dispatches = 0;
  const { steps, run, calls } = setup({
    [elevatePath]: [loss, window()], [statePath]: [noWindow()], [approvalPath]: [loss],
  }, replayOn, undefined, undefined, (target) => (url, init, notDispatched) => {
    if (url.pathname === '/auth/session/browser/elevate' && ++dispatches === 1) return notDispatched;
    return target.fetch(url, init);
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.BackendUnavailable');
  });
  assert.equal(dispatches, 3);
  assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, approvalPath]);
});

test('a declined replay has no local dispatch retry', async () => {
  let attempts = 0;
  const { steps, run, calls } = setup({
    [elevatePath]: [loss], [statePath]: [noWindow(), noWindow()],
  }, replayOn, undefined, undefined, (target) => (url, init, notDispatched) => {
    if (url.pathname === '/auth/session/browser/elevate' && ++attempts === 2) return notDispatched;
    return target.fetch(url, init);
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.equal(attempts, 2);
  assert.deepEqual(calls(), [elevatePath, statePath, statePath]);
});

test('two attested non-dispatches permit one host-bound replay without qualifying for 503', async () => {
  let attempts = 0;
  const { steps, run, calls } = setup({
    [elevatePath]: [loss], [statePath]: [noWindow(), noWindow()],
  }, replayOn, undefined, undefined, (target) => (url, init, notDispatched) => {
    if (url.pathname === '/auth/session/browser/elevate' && ++attempts <= 2) return notDispatched;
    return target.fetch(url, init);
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}));
    assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
  });
  assert.equal(attempts, 3);
  assert.deepEqual(calls(), [statePath, elevatePath, statePath]);
});

const bindingPath = 'GET /auth/session/browser/context';
const bindingAnswer = () => tasselliSessionResponse(tasselliSessionContext());
const backendFailure = () => new Response(null, { status: 503 });

for (const preparation of ['renewal', 'binding'] as const) {
  test(`a preflight ${preparation} 5xx permits one replay without qualifying for 503`, async () => {
    const { steps, run, calls } = setup({
      [elevatePath]: [loss],
      [statePath]: [noWindow(), noWindow()],
      ...(preparation === 'renewal'
        ? { [lapseRefreshPath]: [backendFailure(), tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })] }
        : { [bindingPath]: [backendFailure(), bindingAnswer()] }),
    }, replayOn);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      if (preparation === 'renewal') context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 10_000;
      else delete context.backendCsrf;
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
    });
    assert.deepEqual(calls(), [
      ...(preparation === 'renewal' ? [lapseRefreshPath] : [bindingPath, bindingPath]),
      statePath, ...(preparation === 'renewal' ? [lapseRefreshPath] : []), elevatePath, statePath,
    ]);
  });
}

for (const turn of ['original', 'replay'] as const) {
  test(`a 4xx with a lost body on the ${turn} does not qualify for 503`, async () => {
    const refused = () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('body lost')); },
    }), { status: 403 });
    const { steps, run, calls } = setup({
      [elevatePath]: turn === 'original' ? [refused, loss] : [loss, refused],
      [statePath]: [noWindow(), noWindow()],
    }, replayOn);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}));
      assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
    });
    assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, statePath]);
  });
}

test('credential preparation failure on the replay does not qualify for 503', async () => {
  let active: Ctx;
  const { steps, run, calls } = setup({
    [elevatePath]: [loss],
    [statePath]: [() => { delete active.backendCsrf; return noWindow(); }, noWindow()],
    [bindingPath]: [backendFailure(), bindingAnswer()],
  }, replayOn);
  await run(async (context, event) => {
    active = context;
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}));
    assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
  });
  assert.deepEqual(calls(), [elevatePath, statePath, bindingPath, bindingPath, statePath]);
});

for (const kind of ['bare', 'header', 'fresh', 'ordinary'] as const) {
  test(`the opt-in does not resend a ${kind} request`, async () => {
    const first = kind === 'bare' ? elevatePath : approvalPath;
    const options = { ...replayOn, ...(kind === 'header' ? { strategy: proofHeader() } : {}) };
    const { steps, run, calls, requests } = setup({ [first]: [loss], [statePath]: [noWindow()] }, options);
    await run(async (context, event) => {
      signedIn(context, kind === 'ordinary' ? undefined : 'proof-1');
      const write = kind === 'bare' ? steps.elevate(event, context, 'proof-1') :
        steps.stepUpWrite(event, context, '/settings', {}, { fresh: kind === 'fresh' });
      assert.equal((await rejected(write)).code, kind === 'bare' ? 'Bff.StepUpRequired' : 'Bff.BackendUnavailable');
    });
    assert.deepEqual(calls(), kind === 'bare' ? [elevatePath, statePath] : [approvalPath]);
    assert.equal(requests[0]!.headers.get('x-tasselli-step-up'), kind === 'header' || kind === 'fresh' ? 'proof-1' : null);
  });
}

for (const [name, answer, code] of [
  ['invalid proof', () => tasselliSessionErrorResponse('Authentication.InvalidProof'), 'Authentication.InvalidProof'],
  ['malformed success', () => tasselliSessionResponse({}), 'Bff.InvalidBackendResponse'],
  ['initial restriction', () => tasselliSessionErrorResponse('Authentication.SessionRestricted', { status: 403 }), 'Authentication.SessionRestricted'],
] as const) {
  test(`the opt-in preserves first-attempt handling for ${name}`, async () => {
    const { steps, run, calls } = setup({ [elevatePath]: [answer] }, replayOn);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}, { keepInvalidElevationProof: true }))).code, code);
    });
    assert.deepEqual(calls(), [elevatePath]);
  });
}

test('an anonymous state read does not authorize a replay', async () => {
  const { steps, run, calls } = setup({
    [elevatePath]: [loss], [statePath]: [tasselliSessionErrorResponse('Authentication.InvalidSession')],
  }, replayOn);
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    delete context.cookies[`${prefix}refresh`];
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(calls(), [elevatePath, statePath]);
});

test('the default keeps the original exchange bytes and stops after the state read', async () => {
  const { steps, run, calls, requests } = setup({ [elevatePath]: [loss], [statePath]: [noWindow()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(calls(), [elevatePath, statePath]);
  const original = requests[0]!;
  assert.equal(await original.text(), '{"proof":"proof-1"}');
  assert.include(original.headers.get('cookie'), 'access=a1');
  assert.equal(original.headers.get('x-session-csrf'), 'csrf-1');
  assert.isNull(original.headers.get('x-tasselli-step-up'));
});

test('racing contexts share one replay budget for the checkpointed proof', async () => {
  const store = memoryContextStore();
  let arrived!: () => void;
  const inFlight = new Promise<void>((resolve) => { arrived = resolve; });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const a = setup({
    [elevatePath]: [async () => { arrived(); await gate; return loss(); }, window()],
    [statePath]: [noWindow()], [approvalPath]: [ok()],
  }, replayOn, store);
  const b = setup({}, replayOn, store);
  let entered!: () => void;
  const loaded = new Promise<void>((resolve) => { entered = resolve; });
  let resume!: () => void;
  const stale = new Promise<void>((resolve) => { resume = resolve; });
  await a.run(async (context) => signedIn(context, 'proof-1'));
  const browser = a.browserId()!;
  const second = rejected(b.tab(browser, async (context, event) => {
    entered();
    await stale;
    return b.steps.stepUpWrite(event, context, '/settings', {});
  }));
  await loaded;
  const first = a.tab(browser, (context, event) => a.steps.stepUpWrite(event, context, '/settings', {}));
  await inFlight;
  resume();
  try {
    assert.equal((await second).code, 'Bff.ContextConflict');
  } finally {
    release();
    await first;
  }
  assert.deepEqual(a.calls(), [elevatePath, statePath, elevatePath, approvalPath]);
  assert.deepEqual(b.calls(), []);
});


test('an invalid replay success still uses the normal elevation response validation', async () => {
  for (const bad of [() => tasselliSessionResponse({}), () => new Response('{', { headers: { 'content-type': 'application/json' } })]) {
    const { steps, run, calls } = setup({ [elevatePath]: [loss, bad], [statePath]: [noWindow()] }, replayOn);
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.InvalidBackendResponse');
    });
    assert.deepEqual(calls(), [elevatePath, statePath, elevatePath]);
  }
});

test('unavailable state after a failed replay ends in step-up required', async () => {
  const { steps, run, calls } = setup({
    [elevatePath]: [loss, loss], [statePath]: [noWindow(), new Response(null, { status: 503 })],
  }, replayOn);
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.equal((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.deepEqual(calls(), [elevatePath, statePath, elevatePath, statePath]);
});
