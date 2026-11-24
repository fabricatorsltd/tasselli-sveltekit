import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, defineProductContext, type ContextStore, type KitContext } from './context.ts';
import { foundationSession } from './csrf.ts';
import { AppError } from './internal/app-error.ts';
import { createSession, sealedContext, type SessionOptions } from './session.ts';
import {
  fakeSend,
  foundationAuthenticationState,
  foundationCookie,
  foundationCookieDeletion,
  foundationErrorResponse,
  foundationGrantCookies,
  foundationLoginSecondFactor,
  foundationLoginSignedIn,
  foundationSessionContext,
  foundationSessionErrorResponse,
  foundationSessionGrant,
  foundationSessionInfo,
  foundationSessionResponse,
  foundationSuccessResponse,
  memoryContextStore,
  requestEvent,
  type TestRequestEvent,
} from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.repeat(40),
    locales: ['en', 'de'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.repeat(43),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

type Drafts = { mine: { userId: string; text: string }[]; theme: string | null };
const drafts = defineProductContext<Drafts>({
  initial: () => ({ mine: [], theme: null }),
  validate: (value) => (value && typeof value === 'object' && Array.isArray((value as Drafts).mine) ? (value as Drafts) : undefined),
  on: { signOut: (state) => ({ mine: state.mine, theme: null }) },
});

type Ctx = KitContext<Drafts>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-foundation-';
const client = (value = 'binding-1') => foundationCookie(`${prefix}client`, value, { maxAge: 30 * 86_400 });
const contextAnswer = (csrfToken = 'csrf-1', cookies: string[] = [client()]) => foundationSessionResponse(foundationSessionContext({ csrfToken }), { cookies });
const stateAnswer = (overrides: Record<string, unknown> = {}) => foundationSuccessResponse(foundationAuthenticationState(overrides));

function setup(routes: Record<string, Handler[]>, extra: Partial<SessionOptions<Drafts>> & { store?: ContextStore } = {}) {
  const store = extra.store ?? memoryContextStore();
  const layer = createContextLayer({ config, store, product: drafts });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const unauthorized: string[] = [];
  const session = createSession<Drafts>({
    layer,
    transport: { config, send: fake.send, routes: [{ method: 'POST', path: /^\/orders$/ }, { method: 'GET', path: /^\/orders$/ }] },
    onUnauthorized: (_event, context) => {
      unauthorized.push(context.product.theme ?? 'none');
    },
    ...extra,
  });
  let id: string | undefined;
  const events: TestRequestEvent[] = [];
  const run = async <T>(action: (context: Ctx, event: TestRequestEvent) => Promise<T>): Promise<T> => {
    const event = requestEvent({ url: 'https://app.example/api/x', cookies: id ? { '__Host-app-context': id } : {}, headers: { cookie: 'session=browser' } });
    events.push(event);
    try {
      return await layer.withContext(event, (context) => action(context, event));
    } finally {
      const write = event.cookieWrites.filter((item) => item.name === '__Host-app-context').at(-1);
      if (write?.value) id = write.value;
    }
  };
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { session, layer, store, run, calls, requests: fake.calls, unauthorized, events, browserId: () => id };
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

function signedInJar(context: Ctx, accessExpiresAt = Date.now() + 300_000) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: accessExpiresAt, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

function accessOnlyJar(context: Ctx) {
  signedInJar(context);
  delete context.cookies[`${prefix}refresh`];
}

test('ensureBinding mints a CSRF token once, keeps the backend cookies server-side and re-mints after 25 minutes', async () => {
  const { session, run, calls, requests } = setup({ 'GET /auth/session/browser/context': [contextAnswer('csrf-1'), contextAnswer('csrf-2', [])] });
  await run(async (context, event) => {
    await session.ensureBinding(event, context);
    assert.strictEqual(context.backendCsrf, 'csrf-1');
    assert.strictEqual(context.cookies[`${prefix}client`]?.value, 'binding-1');
  });
  await run(async (context, event) => {
    await session.ensureBinding(event, context);
    context.backendCsrfAt = Date.now() - 26 * 60_000;
    await session.ensureBinding(event, context);
    assert.strictEqual(context.backendCsrf, 'csrf-2');
    assert.strictEqual(context.cookies[`${prefix}client`]?.value, 'binding-1', 'an answer without Set-Cookie keeps the binding');
  });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'GET /auth/session/browser/context']);
  assert.isNull(requests[0]!.headers.get('cookie'), 'no browser cookie and no backend cookie yet');
  assert.isNull(requests[0]!.headers.get('x-session-csrf'), 'reads carry no CSRF token');
  assert.strictEqual(requests[1]!.headers.get('cookie'), `${prefix}client=binding-1`);
});

test('a binding answer without a token is a backend fault', async () => {
  const { session, run } = setup({ 'GET /auth/session/browser/context': [foundationSessionResponse({ requestId: 'x' }, { cookies: [client()] })] });
  await run(async (context, event) => {
    const error = await rejected(session.ensureBinding(event, context));
    assert.strictEqual(error.code, 'Bff.InvalidBackendResponse');
    assert.strictEqual(error.status, 502);
  });
});

test('cookies outside the transport contract fail with 502 and leave the jar as it was', async () => {
  const violations = [
    foundationCookie(`${prefix}access`, 'x', { secure: false }),
    foundationCookie(`${prefix}access`, 'x', { httpOnly: false }),
    foundationCookie(`${prefix}access`, 'x', { domain: 'api.example' }),
    foundationCookie(`${prefix}access`, 'x', { path: '/auth' }),
    `${prefix}access=x; Max-Age=soon; Path=/; Secure; HttpOnly`,
    `${prefix}access=x; Expires=never; Path=/; Secure; HttpOnly`,
    `${prefix}access="quoted value"; Path=/; Secure; HttpOnly`,
  ];
  for (const line of violations) {
    const { session, run } = setup({ 'POST /orders': [foundationSessionResponse({}, { cookies: [foundationCookie(`${prefix}refresh`, 'r2'), line] })] });
    await run(async (context, event) => {
      signedInJar(context);
      const before = structuredClone(context.cookies);
      const error = await rejected(session.upstream(event, context, '/orders', { method: 'POST', body: {} }));
      assert.strictEqual(error.code, 'Bff.InvalidBackendResponse', line);
      assert.deepEqual(context.cookies, before, line);
      assert.strictEqual(context.backendCsrf, 'csrf-1', 'the binding is untouched');
    });
  }
});

test('the jar keeps the Foundation cookies, applies deletions on error answers and ignores other cookies', async () => {
  const lines = [
    foundationCookie(`${prefix}context`, 'assertion'),
    foundationCookie(`${prefix}continuation`, 'sealed', { maxAge: 300 }),
    foundationCookie('__Host-foundation.oidc.intent1', 'i', { sameSite: 'None', maxAge: 300 }),
    foundationCookie('__Host-foundation.external.correlation.abc', 'c'),
    foundationCookie('.AspNetCore.Correlation.xyz', 'n', { path: '/auth/oidc' }),
    foundationCookie('.AspNetCore.OpenIdConnect.Nonce.CfDJ8abc', 'n'),
    foundationCookie('tracking', 'ignored'),
    foundationCookie(`${prefix}other`, 'ignored'),
  ];
  const { session, run, requests } = setup({
    'POST /orders': [foundationSessionResponse({}, { cookies: lines }), foundationSessionErrorResponse('Orders.Gone', { status: 410, cookies: [foundationCookieDeletion(`${prefix}continuation`), `${prefix}context=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; secure; samesite=lax; httponly`] })],
    'GET /orders': [foundationSessionResponse({})],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await session.upstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.sameMembers(Object.keys(context.cookies), [
      `${prefix}access`,
      `${prefix}refresh`,
      `${prefix}client`,
      `${prefix}context`,
      `${prefix}continuation`,
      '__Host-foundation.oidc.intent1',
      '__Host-foundation.external.correlation.abc',
      '.AspNetCore.Correlation.xyz',
      '.AspNetCore.OpenIdConnect.Nonce.CfDJ8abc',
    ]);
    await rejected(session.upstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.notProperty(context.cookies, `${prefix}continuation`, 'a deletion on an error answer is applied');
    assert.notProperty(context.cookies, `${prefix}context`, 'lower-case ASP.NET Core attributes are read');
    await session.upstream(event, context, '/orders');
  });
  const sent = requests[2]!.headers.get('cookie')!;
  assert.notInclude(sent, '.AspNetCore.Correlation', 'a cookie scoped to another path is not sent');
  assert.include(sent, '.AspNetCore.OpenIdConnect.Nonce.CfDJ8abc=n');
  assert.notInclude(sent, 'session=browser', 'browser cookies never reach the backend');
});

test('more than 40 backend cookies is a contract violation', async () => {
  const lines = Array.from({ length: 41 }, (_, index) => foundationCookie(`__Host-foundation.oidc.i${index}`, 'v'));
  const { session, run } = setup({ 'GET /orders': [foundationSessionResponse({}, { cookies: lines })] });
  await run(async (context, event) => {
    assert.strictEqual((await rejected(session.upstream(event, context, '/orders'))).code, 'Bff.InvalidBackendResponse');
    assert.deepEqual(context.cookies, {});
  });
});

test('the cookie prefix and the session paths are configurable', async () => {
  const strategy = sealedContext({ cookiePrefix: '__Host-acme-', paths: { context: '/session/context' } });
  assert.strictEqual(strategy.paths.context, '/session/context');
  assert.strictEqual(strategy.paths.refresh, '/auth/session/browser/refresh');
  const { session, run } = setup(
    { 'GET /session/context': [foundationSessionResponse(foundationSessionContext({ csrfToken: 't' }), { cookies: [foundationCookie('__Host-acme-client', 'b'), client('ignored')] })] },
    { session: strategy },
  );
  await run(async (context, event) => {
    await session.ensureBinding(event, context);
    assert.deepEqual(Object.keys(context.cookies), ['__Host-acme-client']);
  });
  assert.throws(() => sealedContext({ cookiePrefix: 'foundation-' }), /__Host-/);
  assert.throws(() => sealedContext({ paths: { refresh: 'refresh' } }), /absolute path/);
  assert.throws(() => foundationSession({ header: 'bad header' }), /header name/);
});

test('a changed client binding drops the CSRF token and a held proof', async () => {
  const { session, run } = setup({ 'POST /orders': [foundationSessionResponse({}, { cookies: [client('binding-2')] })] });
  await run(async (context, event) => {
    signedInJar(context);
    context.stepUp = { token: 'proof', expiresAt: Date.now() + 60_000 };
    const before = session.strategy.binding?.(event, context);
    assert.isString(before);
    await session.upstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.strictEqual(context.cookies[`${prefix}client`]?.value, 'binding-2');
    assert.notStrictEqual(session.strategy.binding?.(event, context), before);
    assert.isUndefined(context.backendCsrf);
    assert.isUndefined(context.backendCsrfAt);
    assert.isUndefined(context.stepUp);
  });
});

test('a CSRF rejection on a write rebinds and retries once, never twice', async () => {
  const { session, run, calls, requests } = setup({
    'POST /orders': [foundationSessionErrorResponse('Authentication.CsrfRejected'), foundationSessionResponse({ ok: true }), foundationSessionErrorResponse('Authentication.CsrfRejected'), foundationSessionErrorResponse('Authentication.CsrfRejected')],
    'GET /auth/session/browser/context': [contextAnswer('csrf-2', []), contextAnswer('csrf-3', [])],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const result = await session.upstream(event, context, '/orders', { method: 'POST', body: { a: 1 } });
    assert.deepEqual(result.data, { ok: true });
    assert.strictEqual(context.backendCsrf, 'csrf-2');
    const error = await rejected(session.upstream(event, context, '/orders', { method: 'POST', body: { a: 1 } }));
    assert.strictEqual(error.code, 'Authentication.CsrfRejected');
  });
  assert.deepEqual(calls(), ['POST /orders', 'GET /auth/session/browser/context', 'POST /orders', 'POST /orders', 'GET /auth/session/browser/context', 'POST /orders']);
  assert.strictEqual(requests[0]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.strictEqual(requests[2]!.headers.get('x-session-csrf'), 'csrf-2');
  assert.strictEqual(await requests[2]!.text(), '{"a":1}', 'the retry sends the same body');
});

test('a read is never retried on a CSRF rejection, and a lapsed write is refreshed, not rebound', async () => {
  const { session, run, calls } = setup({
    'GET /orders': [foundationSessionErrorResponse('Authentication.CsrfRejected')],
    'POST /orders': [foundationSessionErrorResponse('Authentication.InvalidSession'), foundationSessionResponse({ ok: true })],
    'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant({ csrfToken: 'csrf-r' }), { cookies: foundationGrantCookies() })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await rejected(session.upstream(event, context, '/orders'));
    const result = await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.deepEqual(result.data, { ok: true });
    assert.strictEqual(context.backendCsrf, 'csrf-r');
  });
  assert.deepEqual(calls(), ['GET /orders', 'POST /orders', 'POST /auth/session/browser/refresh', 'POST /orders']);
});

test('authenticatedUpstream refreshes first when the access cookie is missing or about to expire', async () => {
  const { session, run, calls, requests } = setup({
    'POST /auth/session/browser/refresh': [
      foundationSessionResponse(foundationSessionGrant({ csrfToken: 'csrf-r1' }), { cookies: foundationGrantCookies({ access: 'a2' }) }),
      foundationSessionResponse(foundationSessionGrant({ csrfToken: 'csrf-r2' }), { cookies: foundationGrantCookies({ access: 'a3' }) }),
    ],
    'POST /orders': [foundationSessionResponse({}), foundationSessionResponse({}), foundationSessionResponse({})],
  });
  await run(async (context, event) => {
    signedInJar(context, Date.now() + 10_000);
    await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.strictEqual(context.cookies[`${prefix}access`]?.value, 'a2');
    assert.isUndefined(context.refreshRetry, 'the request id is dropped after success');
    delete context.cookies[`${prefix}access`];
    await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh', 'POST /orders', 'POST /auth/session/browser/refresh', 'POST /orders', 'POST /orders']);
  const body = (await requests[0]!.json()) as { requestId: string };
  assert.match(body.requestId, /^[A-Za-z0-9_-]{43}$/);
  assert.strictEqual(requests[0]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.strictEqual(requests[3]!.headers.get('cookie')?.includes(`${prefix}access=a3`), true);
});

test('a lapsed session refreshes and repeats the call once; a second lapse reaches the caller', async () => {
  const { session, run, calls } = setup({
    'POST /orders': [foundationSessionErrorResponse('Authentication.InvalidSession'), foundationSessionErrorResponse('Authentication.Unauthorized')],
    'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.strictEqual(error.code, 'Authentication.Unauthorized');
  });
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh', 'POST /orders']);
});

test('step-up refusals are 401 too but never trigger a refresh', async () => {
  const { session, run, calls } = setup({ 'POST /orders': [foundationErrorResponse('Authentication.StepUpRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }))).code, 'Authentication.StepUpRequired');
  });
  assert.deepEqual(calls(), ['POST /orders']);
});

test('a revoked refresh ends the session: credentials dropped, sessionExpired, onUnauthorized, 401', async () => {
  const { session, run, calls, unauthorized } = setup({
    'POST /orders': [foundationSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [foundationSessionErrorResponse('Authentication.InvalidSession')],
  });
  await run(async (context, event) => {
    signedInJar(context);
    context.product = { mine: [{ userId: 'u1', text: 'kept' }], theme: 'dark' };
    context.preferredLocale = 'de';
    context.elevatedUntil = Date.now() + 60_000;
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.strictEqual(error.code, 'Bff.SessionExpired');
    assert.strictEqual(error.status, 401);
    assert.deepEqual(Object.keys(context.cookies), [`${prefix}client`], 'the binding survives, the credentials do not');
    assert.isUndefined(context.refreshRetry);
    assert.isUndefined(context.preferredLocale);
    assert.isUndefined(context.elevatedUntil);
    assert.deepEqual(context.product, { mine: [], theme: null }, 'no sessionExpired hook: the product state resets');
  });
  assert.strictEqual(unauthorized.length, 1);
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh']);
});

test('two concurrent requests of one browser refresh once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { session, run, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/session/browser/refresh': [
      async () => {
        await gate;
        return foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies({ access: 'a2' }) });
      },
    ],
    'GET /orders': [foundationSessionResponse({ n: 1 }), foundationSessionResponse({ n: 2 })],
  });
  await run(async (context) => {
    signedInJar(context, Date.now() - 1);
  });
  const first = run((context, event) => session.authenticatedUpstream(event, context, '/orders'));
  const second = run((context, event) => session.authenticatedUpstream(event, context, '/orders'));
  release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((result) => result.data), [{ n: 1 }, { n: 2 }]);
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh', 'GET /orders', 'GET /orders']);
});

test('a refresh request id is checkpointed before the send and reused after a crash', async () => {
  const inner = memoryContextStore();
  let failWrites = false;
  const store: ContextStore = {
    read: (id) => inner.read(id),
    write: (id, sealed, version) => (failWrites ? Promise.reject(Object.assign(new Error('disk'), { code: 'EIO' })) : inner.write(id, sealed, version)),
    rotate: (from, to, sealed, version) => inner.rotate(from, to, sealed, version),
    remove: (id) => inner.remove(id),
  };
  const { session, run, requests } = setup(
    {
      'POST /auth/session/browser/refresh': [
        () => {
          failWrites = true;
          return foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() });
        },
        foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() }),
      ],
    },
    { store },
  );
  await run(async (context) => signedInJar(context));
  const original = console.error;
  console.error = () => undefined;
  try {
    const crash = await rejected(run((context, event) => session.refresh(event, context)));
    assert.strictEqual(crash.code, 'Bff.ContextUnavailable', 'the final write fails as a crash would lose it');
  } finally {
    console.error = original;
  }
  failWrites = false;
  await run((context, event) => session.refresh(event, context));
  const [first, second] = await Promise.all(requests.map((request) => request.json() as Promise<{ requestId: string }>));
  assert.strictEqual(second!.requestId, first!.requestId);
});

test('a CSRF rejection of refresh rebinds and resends the same request id', async () => {
  const { session, run, calls, requests } = setup({
    'POST /auth/session/browser/refresh': [foundationSessionErrorResponse('Authentication.CsrfRejected'), foundationSessionResponse(foundationSessionGrant({ csrfToken: 'csrf-r' }), { cookies: foundationGrantCookies() })],
    'GET /auth/session/browser/context': [contextAnswer('csrf-2', [])],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await session.refresh(event, context);
    assert.strictEqual(context.backendCsrf, 'csrf-r');
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh', 'GET /auth/session/browser/context', 'POST /auth/session/browser/refresh']);
  const [first, , second] = await Promise.all(requests.map((request) => request.text()));
  assert.strictEqual(second, first);
});

test('call refreshes a lapsed read once, but not while a login is pending', async () => {
  const { session, run, calls } = setup({
    'GET /orders': [foundationSessionErrorResponse('Authentication.InvalidSession'), foundationSessionResponse({ ok: true }), foundationSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.deepEqual((await session.call(event, context, '/orders')).data, { ok: true });
    context.pending = { kind: 'second-factor', continuation: 'c', methods: ['totp'], expiresAt: Date.now() + 60_000 };
    assert.strictEqual((await rejected(session.call(event, context, '/orders'))).code, 'Authentication.InvalidSession');
  });
  assert.deepEqual(calls(), ['GET /orders', 'POST /auth/session/browser/refresh', 'GET /orders', 'GET /orders']);
});

test('readState parses the authentication state, the product slot and the elevation window', async () => {
  const until = new Date(Date.now() + 120_000).toISOString();
  const { session, run } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'GET /auth/identity/state': [stateAnswer({ session: { elevation: { assurance: 'multiFactor', method: 'totp', expiresAt: until } }, product: { locale: 'de', plan: 'x' }, tenants: [{ tenantId: 't1' }] })],
    },
    {
      stateProduct: (value) => (value && typeof value === 'object' ? (value as { locale: string }) : undefined),
      preferredLocale: (product) => (product as { locale?: string } | null)?.locale,
    },
  );
  await run(async (context, event) => {
    signedInJar(context);
    const state = await session.readState(event, context);
    assert.strictEqual(state.status, 'authenticated');
    if (state.status !== 'authenticated') return;
    assert.strictEqual(state.identity.userId, 'u1');
    assert.strictEqual(state.identity.session.assurance, 'primary');
    assert.deepEqual(state.identity.product, { locale: 'de', plan: 'x' });
    assert.notProperty(state.identity, 'tenants', 'tenants stay out of the Kit state');
    assert.strictEqual(context.elevatedUntil, Date.parse(until));
    assert.strictEqual(context.preferredLocale, 'de');
  });
});

test('a locale outside the configured ones counts as null; an unreported one is dropped', async () => {
  const { session, run } = setup(
    { 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [stateAnswer({ product: { locale: 'fr' } }), stateAnswer({ product: {} })] },
    { preferredLocale: (product) => (product as { locale?: string }).locale },
  );
  await run(async (context, event) => {
    signedInJar(context);
    await session.readState(event, context);
    assert.isNull(context.preferredLocale);
    await session.readState(event, context);
    assert.notProperty(context, 'preferredLocale');
  });
});

test('readState fails closed on a malformed state, a product the validator refuses and a missing envelope', async () => {
  for (const answer of [
    stateAnswer({ version: 2 }),
    stateAnswer({ userId: '' }),
    stateAnswer({ session: { authenticatedAt: 'yesterday' } }),
    stateAnswer({ factors: { password: 'yes', totp: false, passkeys: 0, recoveryCodes: false } }),
    stateAnswer({ product: { bad: true } }),
    foundationSessionResponse(foundationAuthenticationState()),
  ]) {
    const { session, run } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [answer] }, { stateProduct: () => undefined });
    await run(async (context, event) => {
      signedInJar(context);
      const state = await session.readState(event, context);
      assert.deepEqual(state, { status: 'unavailable', error: { code: 'Bff.InvalidBackendResponse', status: 502 } });
    });
  }
});

test('without a session readState answers anonymous and applies noSession', async () => {
  const { session, run, calls } = setup({ 'GET /auth/identity/state': [foundationErrorResponse('Authentication.Unauthorized', { status: 401 })] });
  await run(async (context, event) => {
    accessOnlyJar(context);
    context.product = { mine: [{ userId: 'u1', text: 't' }], theme: 'dark' };
    context.preferredLocale = 'de';
    context.freshProof = Date.now() + 60_000;
    assert.deepEqual(await session.readState(event, context), { status: 'anonymous' });
    assert.deepEqual(context.product, { mine: [], theme: null });
    assert.isUndefined(context.preferredLocale);
    assert.isUndefined(context.freshProof);
  });
  assert.deepEqual(calls(), ['GET /auth/identity/state']);
});

test('a visitor without session cookies reads anonymous without a backend call, a record or a cookie', async () => {
  const { session, run, calls, store, events } = setup({});
  for (let index = 0; index < 5; index++) {
    assert.deepEqual(await run((context, event) => session.readState(event, context)), { status: 'anonymous' });
  }
  assert.deepEqual(calls(), []);
  assert.strictEqual((store as ReturnType<typeof memoryContextStore>).records.size, 0);
  assert.deepEqual(events.flatMap((event) => event.cookieWrites), []);
});

test('readState refreshes a lapsed session once; a revoked one answers anonymous with expired-or-revoked', async () => {
  const lapsed = () => foundationErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { session, run, calls, unauthorized } = setup({
    'GET /auth/identity/state': [lapsed(), stateAnswer(), lapsed()],
    'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() }), foundationSessionErrorResponse('Authentication.InvalidSession')],
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    assert.deepEqual(await session.readState(event, context), { status: 'anonymous', sessionError: 'expired-or-revoked' });
    assert.notProperty(context.cookies, `${prefix}refresh`);
  });
  assert.strictEqual(unauthorized.length, 1);
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/session/browser/refresh', 'GET /auth/identity/state', 'GET /auth/identity/state', 'POST /auth/session/browser/refresh']);
});

test('readState reports a backend failure as unavailable, with the retry deadline of a rate limit', async () => {
  const { session, run } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [foundationErrorResponse('Authentication.AttemptsExceeded', { status: 429, retryAfterSeconds: 30 }), new Response('down', { status: 503 })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const limited = await session.readState(event, context);
    assert.strictEqual(limited.status, 'unavailable');
    if (limited.status === 'unavailable') {
      assert.strictEqual(limited.error.code, 'Authentication.AttemptsExceeded');
      assert.strictEqual(limited.error.status, 429);
      assert.approximately(limited.error.retryAt!, Date.now() + 30_000, 1_000);
    }
    const down = await rejected(session.currentAuth(event, context));
    assert.deepEqual([down.code, down.status], ['Bff.BackendUnavailable', 503]);
  });
});

test('currentAuth answers the signed-in person, or 401 and 429 errors', async () => {
  const { session, run } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [stateAnswer(), foundationErrorResponse('Authentication.Unauthorized', { status: 401 }), foundationErrorResponse('Authentication.AttemptsExceeded', { status: 429, retryAfterSeconds: 12 })],
  });
  await run(async (context, event) => {
    accessOnlyJar(context);
    assert.strictEqual((await session.currentAuth(event, context)).userId, 'u1');
    const anonymous = await rejected(session.currentAuth(event, context));
    assert.deepEqual([anonymous.code, anonymous.status], ['Bff.SignInRequired', 401]);
    const limited = await rejected(session.currentAuth(event, context));
    assert.deepEqual([limited.code, limited.status], ['Authentication.AttemptsExceeded', 429]);
    assert.isAtLeast(limited.retryAfterSeconds!, 11);
  });
});

test('a signed-in login value rotates the context, clears the previous session state and adopts the token', async () => {
  const { session, layer, run, events, browserId } = setup({});
  await run(async (context) => {
    context.product = { mine: [{ userId: 'u0', text: 't' }], theme: 'dark' };
    context.stepUp = { token: 'p', expiresAt: Date.now() + 60_000 };
    context.receipts = [{ id: 'r', expiresAt: Date.now() + 60_000 }];
    context.elevatedUntil = Date.now() + 60_000;
    context.preferredLocale = 'de';
    context.authReturn = 'orders';
  });
  const before = browserId();
  const outcome = await run(async (context, event) => {
    const csrf = await layer.csrfToken(event, context);
    signedInJar(context);
    context.loginStep = { key: 'k', requestId: 'r', expiresAt: Date.now() + 60_000 };
    const result = await session.establishSession(event, context, foundationLoginSignedIn({ csrfToken: 'csrf-login', session: { userId: 'u2' } }));
    assert.notStrictEqual(await layer.csrfToken(event, context), csrf, 'a new synchronizer token');
    assert.isUndefined(context.loginStep);
    assert.strictEqual(context.backendCsrf, 'csrf-login');
    assert.isUndefined(context.stepUp);
    assert.isUndefined(context.receipts);
    assert.isUndefined(context.elevatedUntil);
    assert.strictEqual(context.preferredLocale, 'de', 'kept until the state says otherwise');
    assert.strictEqual(context.authReturn, 'orders', 'kept for the redirect after login');
    assert.deepEqual(context.product, { mine: [], theme: null });
    return result;
  });
  assert.deepEqual(outcome, { status: 'signedIn', userId: 'u2' });
  assert.notStrictEqual(browserId(), before, 'the browser moved to a new context id');
  assert.strictEqual(events.at(-1)!.cookieWrites.at(-1)!.name, '__Host-app-context');
});

test('a grant without status (passkey login) also signs in', async () => {
  const { session, run } = setup({});
  await run(async (context, event) => {
    signedInJar(context);
    assert.deepEqual(await session.establishSession(event, context, foundationSessionGrant({ session: { userId: 'u3' } })), { status: 'signedIn', userId: 'u3' });
  });
});

test('a signed-in answer that left no session cookie is a backend fault and rotates nothing', async () => {
  const { session, layer, run } = setup({});
  await run(async (context, event) => {
    context.product.theme = 'dark';
    const csrf = await layer.csrfToken(event, context);
    assert.strictEqual((await rejected(session.establishSession(event, context, foundationLoginSignedIn()))).code, 'Bff.InvalidBackendResponse');
    assert.strictEqual(await layer.csrfToken(event, context), csrf);
    assert.strictEqual(context.product.theme, 'dark');
  });
});

test('a second-factor answer is validated and held as pending', async () => {
  const { session, run } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [foundationErrorResponse('Authentication.Unauthorized', { status: 401 })],
  });
  await run(async (context, event) => {
    const far = new Date(Date.now() + 3_600_000).toISOString();
    const outcome = await session.establishSession(event, context, foundationLoginSecondFactor({ continuation: 'cont', methods: ['totp', 'passkey'], expiresAt: far }));
    assert.strictEqual(outcome.status, 'secondFactorRequired');
    assert.strictEqual(context.pending?.kind, 'second-factor');
    assert.strictEqual(context.pending?.continuation, 'cont');
    assert.isAtMost(context.pending!.expiresAt, Date.now() + 5 * 60_000, 'capped at 5 minutes');
    const state = await session.readState(event, context);
    assert.deepEqual(state, { status: 'second-factor-required', methods: ['totp', 'passkey'], expiresAt: context.pending!.expiresAt });
    for (const bad of [
      foundationLoginSecondFactor({ methods: ['sms'] }),
      foundationLoginSecondFactor({ methods: ['totp', 'totp'] }),
      foundationLoginSecondFactor({ methods: [] }),
      foundationLoginSecondFactor({ expiresAt: new Date(Date.now() - 1).toISOString() }),
      foundationLoginSecondFactor({ continuation: '' }),
      { status: 'unknown' },
      null,
    ]) {
      assert.strictEqual((await rejected(session.establishSession(event, context, bad))).code, 'Bff.InvalidBackendResponse');
    }
  });
});

test('a legacy proof is exchanged with a checkpointed request id that a retry reuses', async () => {
  const { session, run, requests, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/session/browser/login': [new Response('down', { status: 503 }), foundationSessionResponse(foundationSessionGrant({ csrfToken: 'csrf-l', session: { userId: 'u9' } }), { cookies: [...foundationGrantCookies(), client('binding-2')] })],
  });
  await run(async (context, event) => {
    const error = await rejected(session.establishSession(event, context, { userId: 'u9', proof: 'login-proof' }));
    assert.strictEqual(error.code, 'Backend.RequestFailed');
    assert.strictEqual(context.loginRetry?.proof, 'login-proof');
  });
  const outcome = await run(async (context, event) => {
    const result = await session.completeSession(event, context);
    assert.strictEqual(context.backendCsrf, 'csrf-l', 'the grant token is adopted after the rotated binding dropped the old one');
    assert.isUndefined(context.loginRetry);
    return result;
  });
  assert.deepEqual(outcome, { status: 'signedIn', userId: 'u9' });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/session/browser/login', 'POST /auth/session/browser/login']);
  const [first, second] = await Promise.all([requests[1]!.json(), requests[2]!.json()]) as { requestId: string; userId: string; proof: string }[];
  assert.strictEqual(second!.requestId, first!.requestId);
  assert.deepEqual({ userId: first!.userId, proof: first!.proof }, { userId: 'u9', proof: 'login-proof' });
  const expired = await rejected(run((context, event) => session.completeSession(event, context)));
  assert.deepEqual([expired.code, expired.status], ['Bff.LoginExpired', 409]);
});

test('signOut logs out upstream, forgets the session and keeps only person-scoped product state', async () => {
  const { session, layer, run, calls, requests } = setup({
    'POST /auth/session/browser/logout': [foundationSessionResponse(null, { cookies: [foundationCookieDeletion(`${prefix}access`), foundationCookieDeletion(`${prefix}refresh`), foundationCookieDeletion(`${prefix}client`)] })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    context.product = { mine: [{ userId: 'u1', text: 't' }], theme: 'dark' };
    context.authReturn = 'orders';
    context.pending = { kind: 'x', expiresAt: Date.now() + 60_000 };
    const csrf = await layer.csrfToken(event, context);
    await session.signOut(event, context);
    assert.deepEqual(context.cookies, {});
    assert.isUndefined(context.backendCsrf);
    assert.isUndefined(context.authReturn);
    assert.isUndefined(context.pending);
    assert.deepEqual(context.product, { mine: [{ userId: 'u1', text: 't' }], theme: null });
    assert.notStrictEqual(await layer.csrfToken(event, context), csrf);
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/logout']);
  assert.isNull(requests[0]!.headers.get('content-type'), 'logout has no body');
  assert.strictEqual(requests[0]!.headers.get('x-session-csrf'), 'csrf-1');
});

test('signOut forgets a session the backend no longer knows, but not one it could not reach', async () => {
  const { session, run } = setup({
    'POST /auth/session/browser/logout': [foundationSessionErrorResponse('Authentication.ClientRejected'), foundationSessionErrorResponse('Authentication.ClientRejected'), new Response('down', { status: 503 })],
    'GET /auth/session/browser/context': [contextAnswer('csrf-2', [])],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await session.signOut(event, context);
    assert.deepEqual(context.cookies, {});
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await rejected(session.signOut(event, context))).status, 503);
    assert.property(context.cookies, `${prefix}refresh`);
  });
  await run(async (context, event) => {
    context.cookies = { [`${prefix}client`]: { value: 'binding-1', path: '/' } };
    await session.signOut(event, context);
    assert.deepEqual(context.cookies, {}, 'without a refresh cookie nothing is sent');
  });
});

test('revokeAll ends this session too; revokeOthers keeps it', async () => {
  const { session, run, calls, requests } = setup({
    'POST /auth/session/browser/revoke-others': [foundationSessionResponse(null)],
    'POST /auth/session/browser/revoke-all': [foundationSessionResponse(null)],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await session.revokeOthers(event, context);
    assert.property(context.cookies, `${prefix}access`);
    context.stepUp = { token: 'proof', expiresAt: Date.now() + 60_000 };
    await session.revokeAll(event, context);
    assert.deepEqual(context.cookies, {});
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/revoke-others', 'POST /auth/session/browser/revoke-all']);
  assert.isNull(requests[1]!.headers.get('x-fabricators-step-up'), 'a held proof goes only through /elevation');
});

test('the strategy routes are registered; product routes stay the product list', async () => {
  const { session, run } = setup({});
  await run(async (context, event) => {
    assert.strictEqual((await rejected(session.upstream(event, context, '/auth/session/browser/revoke/abc', { method: 'POST' }))).code, 'Bff.RouteRejected');
  });
});

test('a refresh rewrites the client cookie but keeps the binding: the CSRF token and a held proof survive', async () => {
  const { session, run } = setup({
    'POST /auth/session/browser/refresh': [foundationSessionResponse(foundationSessionGrant({ csrfToken: 'csrf-r' }), { cookies: foundationGrantCookies({ client: 'binding-rewritten' }) })],
    'POST /orders': [foundationSessionResponse({})],
  });
  await run(async (context, event) => {
    signedInJar(context, Date.now() - 1);
    context.stepUp = { token: 'proof', expiresAt: Date.now() + 60_000 };
    const before = session.strategy.binding?.(event, context);
    await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.strictEqual(context.cookies[`${prefix}client`]?.value, 'binding-rewritten');
    assert.strictEqual(session.strategy.binding?.(event, context), before, 'the binding id survives the resealed cookie');
    assert.strictEqual(context.stepUp?.token, 'proof');
    assert.strictEqual(context.backendCsrf, 'csrf-r');
  });
});

test('ASP.NET Core and runtime bridge nonce cookies with data-protected names are kept', async () => {
  const tail = 'CfDJ8' + 'Ab9_-'.repeat(60);
  const names = [`.AspNetCore.OpenIdConnect.Nonce.${tail}`, `__Host-foundation.external.nonce.${tail}`, `.AspNetCore.Correlation.${tail}`];
  const { session, run } = setup({ 'GET /orders': [foundationSessionResponse({}, { cookies: names.map((name) => foundationCookie(name, 'N', { maxAge: 900 })) })] });
  await run(async (context, event) => {
    await session.upstream(event, context, '/orders');
    assert.sameMembers(Object.keys(context.cookies), names);
  });
});

test('a superseded refresh ends the session instead of retrying the same request id forever', async () => {
  const { session, run, unauthorized } = setup({ 'POST /auth/session/browser/refresh': [foundationSessionErrorResponse('Authentication.RefreshSuperseded')] });
  await run(async (context, event) => {
    signedInJar(context, Date.now() - 1);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.strictEqual(error.code, 'Bff.SessionExpired');
    assert.isUndefined(context.refreshRetry);
    assert.notProperty(context.cookies, `${prefix}refresh`);
  });
  assert.strictEqual(unauthorized.length, 1);
});

test('a write refused for an unusable binding binds again and retries once', async () => {
  const { session, run, calls } = setup({
    'POST /orders': [foundationSessionErrorResponse('Authentication.ClientRejected'), foundationSessionResponse({ ok: true })],
    'GET /auth/session/browser/context': [contextAnswer('csrf-2', [client('binding-2')])],
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.deepEqual((await session.upstream(event, context, '/orders', { method: 'POST', body: {} })).data, { ok: true });
    assert.strictEqual(context.backendCsrf, 'csrf-2');
  });
  assert.deepEqual(calls(), ['POST /orders', 'GET /auth/session/browser/context', 'POST /orders']);
});

test('a throwing signIn hook leaves nothing under the pre-login context id', async () => {
  const store = memoryContextStore();
  const failing = defineProductContext<null>({ initial: () => null, validate: () => null, on: { signIn: () => { throw new Error('product bug'); } } });
  const layer = createContextLayer({ config, store, product: failing });
  const session = createSession({ layer, transport: { config, send: fakeSend([]).send, routes: [] } });
  const first = requestEvent();
  await layer.withContext(first, async (context) => void (context.refreshRetry = 'x'));
  const before = first.cookieWrites.at(-1)!.value!;
  const event = requestEvent({ cookies: { '__Host-app-context': before } });
  try {
    await layer.withContext(event, async (context) => {
      signedInJar(context as unknown as Ctx);
      await session.establishSession(event, context, foundationLoginSignedIn());
    });
    assert.fail('the hook throws');
  } catch (error) {
    assert.match(String(error), /product bug/);
  }
  assert.isFalse(store.records.has(before), 'the grant was not stored under the old id');
  const after = event.cookieWrites.at(-1)!.value!;
  assert.notStrictEqual(after, before);
  assert.isTrue(store.records.has(after));
});

test('admitWrite takes only same-origin writes that carry the context CSRF token', async () => {
  const { session, layer, store } = setup({});
  const first = requestEvent();
  const token = await layer.withContext(first, async (context) => layer.csrfToken(first, context));
  const id = first.cookieWrites.at(-1)!.value!;
  const write = (headers: Record<string, string>, cookies: Record<string, string> = { '__Host-app-context': id }) => {
    const event = requestEvent({ method: 'POST', cookies, headers });
    return layer.withContext(event, async (context) => session.admitWrite(event, context));
  };
  await write({ origin: 'https://app.example', 'x-app-csrf': token, 'sec-fetch-site': 'same-origin' });
  for (const headers of [
    { origin: 'https://evil.example', 'x-app-csrf': token } as Record<string, string>,
    { 'x-app-csrf': token },
    { origin: 'https://app.example', 'x-app-csrf': token, 'sec-fetch-site': 'cross-site' },
    { origin: 'https://app.example' },
    { origin: 'https://app.example', 'x-app-csrf': 'x'.repeat(43) },
  ]) {
    const error = await rejected(write(headers));
    assert.deepEqual([error.code, error.status], ['Bff.CsrfRejected', 403], JSON.stringify(headers));
  }
  const size = (store as ReturnType<typeof memoryContextStore>).records.size;
  await rejected(write({ origin: 'https://app.example', 'x-app-csrf': 'y'.repeat(43) }, {}));
  assert.strictEqual((store as ReturnType<typeof memoryContextStore>).records.size, size, 'a refused write of a new browser stores nothing');
});

test('an impersonation grant goes through establishSession: a new context and the product signIn hook', async () => {
  const { session, run, browserId } = setup({});
  await run(async (context) => {
    context.product = { mine: [{ userId: 'staff', text: 't' }], theme: 'dark' };
  });
  const before = browserId();
  const outcome = await run(async (context, event) => {
    signedInJar(context);
    const grant = { session: foundationSessionInfo({ userId: 'u7', actor: { userId: 'staff' } }), csrfToken: 'csrf-imp' };
    const result = await session.establishSession(event, context, grant);
    assert.strictEqual(context.backendCsrf, 'csrf-imp');
    assert.deepEqual(context.product, { mine: [], theme: null });
    return result;
  });
  assert.deepEqual(outcome, { status: 'signedIn', userId: 'u7' });
  assert.notStrictEqual(browserId(), before);
});

test('the browser CSRF header of admitWrite is configurable', async () => {
  const { session, layer } = setup({}, { clientHeaders: { csrf: 'X-Acme-CSRF' } });
  const first = requestEvent();
  const token = await layer.withContext(first, async (context) => layer.csrfToken(first, context));
  const cookies = { '__Host-app-context': first.cookieWrites.at(-1)!.value! };
  const event = requestEvent({ method: 'POST', cookies, headers: { origin: 'https://app.example', 'x-acme-csrf': token } });
  await layer.withContext(event, async (context) => session.admitWrite(event, context));
  const other = requestEvent({ method: 'POST', cookies, headers: { origin: 'https://app.example', 'x-app-csrf': token } });
  assert.strictEqual((await rejected(layer.withContext(other, async (context) => session.admitWrite(other, context)))).code, 'Bff.CsrfRejected');
  assert.throws(() => setup({}, { clientHeaders: { csrf: 'bad header' } }), /header name/);
});

test('a redirect the route does not allow is refused before its cookies reach the jar', async () => {
  const { session, run } = setup({ 'GET /orders': [new Response(null, { status: 302, headers: { location: '/x', 'set-cookie': client('binding-evil') } })] });
  await run(async (context, event) => {
    signedInJar(context);
    const before = structuredClone(context.cookies);
    assert.strictEqual((await rejected(session.upstream(event, context, '/orders'))).code, 'Bff.InvalidBackendResponse');
    assert.deepEqual(context.cookies, before);
    assert.strictEqual(context.backendCsrf, 'csrf-1', 'no binding change was seen');
  });
});

test('a held login step does not stop readState from refreshing a lapsed session', async () => {
  const lapsed = () => foundationErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { session, run, calls } = setup({
    'GET /auth/identity/state': [lapsed(), stateAnswer()],
    'POST /auth/session/browser/refresh': [
      foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() }),
      foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() }),
    ],
    'GET /orders': [lapsed(), foundationSessionResponse({ ok: true })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    context.product.theme = 'dark';
    context.loginStep = { key: '/login/password:x', requestId: 'r'.repeat(43), expiresAt: Date.now() + 60_000 };
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    assert.strictEqual(context.product.theme, 'dark', 'no noSession reset');
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 300_000;
    assert.deepEqual((await session.call(event, context, '/orders')).data, { ok: true });
  });
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/session/browser/refresh', 'GET /auth/identity/state', 'GET /orders', 'POST /auth/session/browser/refresh', 'GET /orders']);
});

test('only a pending second factor stops the refresh of a lapsed session; a pending OIDC flow does not', async () => {
  const lapsed = () => foundationErrorResponse('Authentication.InvalidSession', { status: 401 });
  const grant = () => foundationSessionResponse(foundationSessionGrant(), { cookies: foundationGrantCookies() });
  const { session, run, calls } = setup({
    'GET /auth/identity/state': [lapsed(), stateAnswer(), lapsed()],
    'POST /auth/session/browser/refresh': [grant(), grant()],
    'GET /orders': [lapsed(), foundationSessionResponse({ ok: true }), lapsed()],
  });
  await run(async (context, event) => {
    signedInJar(context);
    context.product.theme = 'dark';
    context.pending = { kind: 'oidc', provider: 'google', expiresAt: Date.now() + 60_000 };
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    assert.strictEqual(context.product.theme, 'dark', 'no noSession reset');
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 300_000;
    assert.deepEqual((await session.call(event, context, '/orders')).data, { ok: true });
    context.pending = { kind: 'second-factor', continuation: 'c', methods: ['totp'], expiresAt: Date.now() + 60_000 };
    assert.strictEqual((await rejected(session.call(event, context, '/orders'))).code, 'Authentication.InvalidSession');
    assert.notStrictEqual((await session.readState(event, context)).status, 'authenticated');
  });
  assert.deepEqual(calls(), [
    'GET /auth/identity/state',
    'POST /auth/session/browser/refresh',
    'GET /auth/identity/state',
    'GET /orders',
    'POST /auth/session/browser/refresh',
    'GET /orders',
    'GET /orders',
    'GET /auth/identity/state',
  ]);
});
