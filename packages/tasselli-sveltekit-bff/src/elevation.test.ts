import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation, elevation, proofHeader, type ElevationOptions } from './elevation.ts';
import { AppError } from './internal/app-error.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  foundationErrorResponse,
  foundationGrantCookies,
  foundationSessionErrorResponse,
  foundationSessionGrant,
  foundationSessionInfo,
  foundationSessionResponse,
  memoryContextStore,
  requestEvent,
} from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.repeat(40),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.repeat(43),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);
const prefix = '__Host-foundation-';
const elevatePath = 'POST /auth/session/browser/elevate';

function setup(routes: Record<string, Handler[]>, extra: Partial<ElevationOptions<null>> = {}) {
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [{ method: 'PUT', path: /^\/settings$/ }, { method: 'POST', path: /^\/settings$/ }] } });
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
  return { steps, run, calls, requests: fake.calls };
}

function signedIn(context: Ctx, proof?: string) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', path: '/' },
    [`${prefix}client`]: { value: 'b1', path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
  if (proof) context.stepUp = { token: proof, expiresAt: Date.now() + 60_000 };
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

const window = (until = new Date(Date.now() + 300_000).toISOString()) => foundationSessionResponse({ session: foundationSessionInfo({ elevatedUntil: until, elevatedAssurance: 3 }) });
const ok = () => foundationSessionResponse({ saved: true });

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
  assert.isNull(requests[1]!.headers.get('x-fabricators-step-up'), 'never also sent in the header');
});

test('ElevationUnavailable and 429 send the proof in the step-up header instead', async () => {
  for (const refusal of [foundationSessionErrorResponse('Authentication.ElevationUnavailable'), new Response(null, { status: 429, headers: { 'retry-after': '5' } })]) {
    const { steps, run, calls, requests } = setup({ [elevatePath]: [refusal], 'POST /settings': [ok()] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      await steps.stepUpWrite(event, context, '/settings', {});
    });
    assert.deepEqual(calls(), [elevatePath, 'POST /settings']);
    assert.strictEqual(requests[1]!.headers.get('x-fabricators-step-up'), 'proof-1');
  }
});

test('a lost elevate answer is retried once with the same proof; InvalidProof then asks for a new step-up', async () => {
  const { steps, run, calls, requests } = setup({ [elevatePath]: [new Response(null, { status: 502 }), foundationSessionErrorResponse('Authentication.InvalidProof')] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'settings/security' }));
    assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
    assert.isUndefined(context.stepUp);
    assert.strictEqual(context.authReturn, 'settings/security');
    assert.approximately(context.authReturnExpiresAt!, Date.now() + 30 * 60_000, 1_000);
  });
  assert.deepEqual(calls(), [elevatePath, elevatePath]);
  const [first, second] = await Promise.all(requests.map((request) => request.text()));
  assert.strictEqual(second, first);
});

test('a refused proof is dropped; a restricted session keeps it unspent; other answers reach the caller', async () => {
  {
    const { steps, run } = setup({ [elevatePath]: [foundationSessionErrorResponse('Authentication.InvalidProof')] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
      assert.isUndefined(context.stepUp);
    });
  }
  {
    const { steps, run, calls } = setup({ [elevatePath]: [foundationSessionErrorResponse('Authentication.SessionRestricted')] });
    await run(async (context, event) => {
      signedIn(context, 'proof-1');
      assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Authentication.SessionRestricted');
      assert.deepEqual({ token: context.stepUp?.token, used: context.stepUp?.used }, { token: 'proof-1', used: false });
    });
    assert.deepEqual(calls(), [elevatePath]);
  }
  {
    const { steps, run } = setup({ [elevatePath]: [foundationSessionErrorResponse('Authentication.InvalidInput')] });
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
    'POST /settings': [foundationErrorResponse('Authentication.StepUpRequired', { status: 401 }), ok()],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'settings' }));
    assert.strictEqual(error.code, 'Bff.StepUpRequired');
    assert.isAbove(context.freshProof!, Date.now());
    assert.strictEqual(context.authReturn, 'settings');
    context.stepUp = { token: 'proof-2', expiresAt: Date.now() + 60_000 };
    await steps.stepUpWrite(event, context, '/settings', {});
    assert.isUndefined(context.freshProof, 'spent by the write that used it');
    assert.isUndefined(context.authReturn, 'a write that succeeds clears the return target');
  });
  assert.deepEqual(calls(), [elevatePath, 'POST /settings', 'POST /settings']);
  assert.strictEqual(requests[2]!.headers.get('x-fabricators-step-up'), 'proof-2');
});

test('ReauthenticationRequired under an open window also marks the next proof for the header', async () => {
  const { steps, run } = setup({ 'POST /settings': [foundationErrorResponse('Authentication.ReauthenticationRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context);
    context.elevatedUntil = Date.now() + 60_000;
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
    assert.isAbove(context.freshProof!, Date.now());
  });
});

test('MfaLoginRequired passes through: a step-up cannot fix it', async () => {
  const { steps, run } = setup({ 'POST /settings': [foundationErrorResponse('Authentication.MfaLoginRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, returnView: 'settings' }));
    assert.strictEqual(error.code, 'Authentication.MfaLoginRequired');
    assert.isUndefined(context.authReturn);
  });
});

test('fresh writes send the proof in the header; without a header they fail closed and send nothing', async () => {
  const { steps, run, requests } = setup({ 'POST /settings': [ok()] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {}, { fresh: true, idempotencyKey: 'k'.repeat(16) });
  });
  assert.strictEqual(requests[0]!.headers.get('x-fabricators-step-up'), 'proof-1');

  const closed = setup({}, { strategy: elevation({ header: null }) });
  await closed.run(async (context, event) => {
    signedIn(context, 'proof-1');
    const error = await rejected(closed.steps.stepUpWrite(event, context, '/settings', {}, { fresh: true }));
    assert.deepEqual([error.code, error.status], ['Bff.InvalidConfiguration', 503]);
  });
  assert.deepEqual(closed.calls(), []);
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
  const { steps, run, requests } = setup({ 'POST /settings': [new Response(null, { status: 503 }), foundationErrorResponse('Authentication.StepUpRequired', { status: 401 })] }, { strategy: proofHeader() });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).status, 503);
    assert.isTrue(context.stepUp?.used);
  });
  await run(async (context, event) => {
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.StepUpRequired');
  });
  assert.strictEqual(requests[0]!.headers.get('x-fabricators-step-up'), 'proof-1');
  assert.isNull(requests[1]!.headers.get('x-fabricators-step-up'));
});

test('a lapsed session is refreshed and the write repeated with the same proof', async () => {
  const { steps, run, calls, requests } = setup(
    {
      'POST /settings': [foundationSessionErrorResponse('Authentication.InvalidSession'), ok()],
      'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() })],
    },
    { strategy: proofHeader() },
  );
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.stepUpWrite(event, context, '/settings', {});
  });
  assert.deepEqual(calls(), ['POST /settings', 'POST /auth/session/browser/refresh', 'POST /settings']);
  assert.strictEqual(requests[2]!.headers.get('x-fabricators-step-up'), 'proof-1');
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
  const { steps, run } = setup({ 'POST /settings': [foundationErrorResponse('Authentication.StepUpRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedIn(context);
    await rejected(steps.stepUpWrite(event, context, '/settings', {}, { returnView: 'https://evil.example' }));
    assert.isUndefined(context.authReturn);
  });
  const bare = setup({ 'POST /settings': [foundationErrorResponse('Authentication.StepUpRequired', { status: 401 })] }, { returnTarget: undefined });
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
    'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies({ client: 'b1-rewritten' }) })],
    [elevatePath]: [foundationSessionErrorResponse('Authentication.SessionRestricted')],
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
  const { steps, run, calls } = setup({ [elevatePath]: [foundationSessionResponse({ session: foundationSessionInfo({ elevatedUntil: null }) })] });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    assert.strictEqual((await rejected(steps.stepUpWrite(event, context, '/settings', {}))).code, 'Bff.InvalidBackendResponse');
    assert.isTrue(context.stepUp?.used);
  });
  assert.deepEqual(calls(), [elevatePath]);
});

test('revokeAll sends a held proof once in the header and forgets this session; revokeOthers keeps it', async () => {
  const { steps, run, calls, requests } = setup({
    'POST /auth/session/browser/revoke-others': [foundationSessionResponse(null)],
    'POST /auth/session/browser/revoke-all': [foundationSessionResponse(null)],
  });
  await run(async (context, event) => {
    signedIn(context, 'proof-1');
    await steps.revokeOthers(event, context);
    assert.property(context.cookies, `${prefix}access`);
    context.stepUp = { token: 'proof-2', expiresAt: Date.now() + 60_000 };
    await steps.revokeAll(event, context);
    assert.deepEqual(context.cookies, {});
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/revoke-others', 'POST /auth/session/browser/revoke-all']);
  assert.strictEqual(requests[0]!.headers.get('x-fabricators-step-up'), 'proof-1');
  assert.strictEqual(requests[1]!.headers.get('x-fabricators-step-up'), 'proof-2');
  assert.isNull(requests[1]!.headers.get('content-type'), 'no body');
});
