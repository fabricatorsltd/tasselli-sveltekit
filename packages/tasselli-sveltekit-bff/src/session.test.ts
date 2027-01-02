import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, defineProductContext, identityContextFields, kitContextFields, type ContextStore, type IdentityEventInfo, type KitContext } from './context.ts';
import { csrfContextFields } from './csrf.ts';
import { elevationContextFields } from './elevation.ts';
import { ceremonyContextFields } from './ceremonies.ts';
import { tasselliSession } from './csrf.ts';
import { background } from '../../tasselli-bff/src/internal/access-refusal.ts';
import { AppError } from '../../tasselli-bff/src/internal/app-error.ts';
import { flowAccess } from '../../tasselli-bff/src/internal/flow-context.ts';
import { identityListeners } from '../../tasselli-bff/src/internal/identity-listeners.ts';
import { recordName } from '../../tasselli-bff/src/internal/record-name.ts';
import { createSession, parseAuthenticationState, sealedContext, sessionContextFields, type AuthenticationState, type SessionOptions, type SessionRequestOptions } from './session.ts';
import {
  fakeSend,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliCookieDeletion,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliLoginSecondFactor,
  tasselliLoginSignedIn,
  tasselliSessionContext,
  tasselliSessionErrorResponse,
  tasselliSessionGrant,
  tasselliSessionInfo,
  tasselliSessionResponse,
  tasselliSuccessResponse,
  tasselliTestUserId,
  memoryContextStore,
  requestEvent,
  type TestRequestEvent,
} from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en', 'de'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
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

const prefix = '__Host-tasselli-';
const client = (value = 'binding-1') => tasselliCookie(`${prefix}client`, value, { maxAge: 30 * 86_400 });
const contextAnswer = (csrfToken = 'csrf-1', cookies: string[] = [client()]) => tasselliSessionResponse(tasselliSessionContext({ csrfToken }), { cookies });
const stateAnswer = (overrides: Record<string, unknown> = {}) => tasselliSuccessResponse(tasselliAuthenticationState(overrides));

function setup(routes: Record<string, Handler[]>, extra: Partial<SessionOptions<Drafts>> & { store?: ContextStore; product?: typeof drafts } = {}) {
  const store = extra.store ?? memoryContextStore();
  const layer = createContextLayer({ config, store, product: extra.product ?? drafts });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const unauthorized: string[] = [];
  const session = createSession<Drafts>({
    layer,
    transport: { config, send: fake.send, routes: [{ method: 'POST', path: /^\/orders$/ }, { method: 'GET', path: /^\/orders$/ }, { method: 'POST', path: /^\/auth\/identity\/factors\/totp\/enrollment\/complete$/ }, { method: 'POST', path: /^\/orders\/factors\/totp\/enrollment\/complete$/ }] },
    onUnauthorized: (_event, context) => {
      unauthorized.push(context.product.theme ?? 'none');
    },
    ...extra,
  });
  let id: string | undefined;
  const events: TestRequestEvent[] = [];
  const run = async <T>(action: (context: Ctx, event: TestRequestEvent) => Promise<T>): Promise<T> => {
    const event = requestEvent({ url: 'https://app.example/api/x', cookies: id ? { '__Host-app-context': id } : {}, headers: { cookie: 'session=browser', 'user-agent': 'Browser/2.0' } });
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

// A later request of the same browser: its own cookie jar, so it reads the state again instead of sharing the answer
// an earlier read of the request got.
const later = (event: TestRequestEvent) => ({ ...event, cookies: requestEvent({ cookies: { '__Host-app-context': event.cookies.get('__Host-app-context') ?? '' } }).cookies }) as TestRequestEvent;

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
  const { session, run } = setup({ 'GET /auth/session/browser/context': [tasselliSessionResponse({ requestId: 'x' }, { cookies: [client()] })] });
  await run(async (context, event) => {
    const error = await rejected(session.ensureBinding(event, context));
    assert.strictEqual(error.code, 'Bff.InvalidBackendResponse');
    assert.strictEqual(error.status, 502);
  });
});

test('cookies outside the transport contract fail with 502 and leave the jar as it was', async () => {
  const violations = [
    tasselliCookie(`${prefix}access`, 'x', { secure: false }),
    tasselliCookie(`${prefix}access`, 'x', { httpOnly: false }),
    tasselliCookie(`${prefix}access`, 'x', { domain: 'api.example' }),
    tasselliCookie(`${prefix}access`, 'x', { path: '/auth' }),
    `${prefix}access=x; Max-Age=soon; Path=/; Secure; HttpOnly`,
    `${prefix}access=x; Expires=never; Path=/; Secure; HttpOnly`,
    `${prefix}access="quoted value"; Path=/; Secure; HttpOnly`,
  ];
  for (const line of violations) {
    const { session, run } = setup({ 'POST /orders': [tasselliSessionResponse({}, { cookies: [tasselliCookie(`${prefix}refresh`, 'r2'), line] })] });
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

test('the jar keeps the Tasselli cookies, applies deletions on error answers and ignores other cookies', async () => {
  const lines = [
    tasselliCookie(`${prefix}context`, 'assertion'),
    tasselliCookie(`${prefix}continuation`, 'sealed', { maxAge: 300 }),
    tasselliCookie('__Host-tasselli.oidc.intent1', 'i', { sameSite: 'None', maxAge: 300 }),
    tasselliCookie('__Host-tasselli.external.correlation.abc', 'c'),
    tasselliCookie('.AspNetCore.Correlation.xyz', 'n', { path: '/auth/oidc' }),
    tasselliCookie('.AspNetCore.OpenIdConnect.Nonce.CfDJ8abc', 'n'),
    tasselliCookie('tracking', 'ignored'),
    tasselliCookie(`${prefix}other`, 'ignored'),
  ];
  const { session, run, requests } = setup({
    'POST /orders': [tasselliSessionResponse({}, { cookies: lines }), tasselliSessionErrorResponse('Orders.Gone', { status: 410, cookies: [tasselliCookieDeletion(`${prefix}continuation`), `${prefix}context=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/; secure; samesite=lax; httponly`] })],
    'GET /orders': [tasselliSessionResponse({})],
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
      '__Host-tasselli.oidc.intent1',
      '__Host-tasselli.external.correlation.abc',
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
  const lines = Array.from({ length: 41 }, (_, index) => tasselliCookie(`__Host-tasselli.oidc.i${index}`, 'v'));
  const { session, run } = setup({ 'GET /orders': [tasselliSessionResponse({}, { cookies: lines })] });
  await run(async (context, event) => {
    assert.strictEqual((await rejected(session.upstream(event, context, '/orders'))).code, 'Bff.InvalidBackendResponse');
    assert.deepEqual(context.cookies, {});
  });
});

test('the provider reauthentication handoff of Tasselli 0.33 is kept under the prefix, sent back, deleted, and is no bridge cookie', async () => {
  const handoff = tasselliCookie(`${prefix}reauthentication`, 'sealed-handoff', { maxAge: 300 });
  const { session, run, requests, events } = setup({
    'POST /orders': [tasselliSessionResponse({}, { cookies: [handoff] }), tasselliSessionResponse({}, { cookies: [tasselliCookieDeletion(`${prefix}reauthentication`)] })],
    'GET /orders': [tasselliSessionResponse({})],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await session.upstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.strictEqual(context.cookies[`${prefix}reauthentication`]?.value, 'sealed-handoff');
    assert.isFalse(session.strategy.isBridgeCookie!(`${prefix}reauthentication`), 'set by the callback, not by a begin');
    await session.upstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.notProperty(context.cookies, `${prefix}reauthentication`, 'the completion deletes it');
    await session.upstream(event, context, '/orders');
  });
  assert.include(requests[1]!.headers.get('cookie')!, `${prefix}reauthentication=sealed-handoff`);
  assert.notInclude(requests[2]!.headers.get('cookie')!, 'reauthentication');
  assert.deepEqual(events.flatMap((event) => event.cookieWrites.map((write) => write.name)).filter((name) => name !== '__Host-app-context'), [], 'never a browser cookie');
  const acme = sealedContext({ cookiePrefix: '__Host-acme-' });
  assert.isFalse(acme.isBridgeCookie!('__Host-acme-reauthentication'));
  const jar = { cookies: {} } as unknown as KitContext<unknown>;
  acme.acceptResponse(requestEvent(), jar, new Headers([['set-cookie', tasselliCookie('__Host-acme-reauthentication', 'h')], ['set-cookie', tasselliCookie(`${prefix}reauthentication`, 'other')]]), '/x');
  assert.deepEqual(Object.keys(jar.cookies), ['__Host-acme-reauthentication'], 'under the configured prefix only');
});

test('the cookie prefix and the session paths are configurable', async () => {
  const strategy = sealedContext({ cookiePrefix: '__Host-acme-', paths: { context: '/session/context' } });
  assert.strictEqual(strategy.paths.context, '/session/context');
  assert.strictEqual(strategy.paths.refresh, '/auth/session/browser/refresh');
  const { session, run } = setup(
    { 'GET /session/context': [tasselliSessionResponse(tasselliSessionContext({ csrfToken: 't' }), { cookies: [tasselliCookie('__Host-acme-client', 'b'), client('ignored'), tasselliCookie('__Host-tasselli.oidc.intent1', 'i'), tasselliCookie('__Host-tasselli.external.correlation.abc', 'c'), tasselliCookie('__Host-acme.oidc.intent1', 'ignored')] })] },
    { session: strategy },
  );
  await run(async (context, event) => {
    await session.ensureBinding(event, context);
    assert.sameMembers(Object.keys(context.cookies), ['__Host-acme-client', '__Host-tasselli.oidc.intent1', '__Host-tasselli.external.correlation.abc'], 'the bridge cookies keep their fixed names under any prefix');
  });
  assert.throws(() => sealedContext({ cookiePrefix: 'tasselli-' }), /__Host-/);
  assert.throws(() => sealedContext({ paths: { refresh: 'refresh' } }), /absolute path/);
  assert.throws(() => tasselliSession({ header: 'bad header' }), /header name/);
});

test('a changed client binding drops the CSRF token and a held proof', async () => {
  const { session, run } = setup({ 'POST /orders': [tasselliSessionResponse({}, { cookies: [client('binding-2')] })] });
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
    'POST /orders': [tasselliSessionErrorResponse('Authentication.CsrfRejected'), tasselliSessionResponse({ ok: true }), tasselliSessionErrorResponse('Authentication.CsrfRejected'), tasselliSessionErrorResponse('Authentication.CsrfRejected')],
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
  const { session, run, calls, requests } = setup({
    'GET /orders': [tasselliSessionErrorResponse('Authentication.CsrfRejected')],
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession'), tasselliSessionResponse({ ok: true })],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-r' }), { cookies: tasselliGrantCookies() })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await rejected(session.upstream(event, context, '/orders'));
    const result = await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.deepEqual(result.data, { ok: true });
    assert.strictEqual(context.backendCsrf, 'csrf-r');
  });
  assert.deepEqual(calls(), ['GET /orders', 'POST /orders', 'POST /auth/session/browser/refresh', 'POST /orders']);
  assert.deepEqual(requests.map((request) => request.headers.get('user-agent') === 'Browser/2.0'), [false, false, true, false], 'only the refresh carries the browser user agent');
});

test('authenticatedUpstream refreshes first when the access cookie is missing or about to expire', async () => {
  const { session, run, calls, requests } = setup({
    'POST /auth/session/browser/refresh': [
      tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-r1' }), { cookies: tasselliGrantCookies({ access: 'a2' }) }),
      tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-r2' }), { cookies: tasselliGrantCookies({ access: 'a3' }) }),
    ],
    'POST /orders': [tasselliSessionResponse({}), tasselliSessionResponse({}), tasselliSessionResponse({})],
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
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession'), tasselliSessionErrorResponse('Authentication.Unauthorized')],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.strictEqual(error.code, 'Authentication.Unauthorized');
  });
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh', 'POST /orders']);
});

test('step-up refusals are 401 too but never trigger a refresh', async () => {
  const { session, run, calls } = setup({ 'POST /orders': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] });
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }))).code, 'Authentication.StepUpRequired');
  });
  assert.deepEqual(calls(), ['POST /orders']);
});

test('a revoked refresh ends the session: credentials dropped, sessionExpired, onUnauthorized, 401', async () => {
  const { session, run, calls, unauthorized } = setup({
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidSession')],
  });
  await run(async (context, event) => {
    signedInJar(context);
    context.product = { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'kept' }], theme: 'dark' };
    context.preferredLocale = 'de';
    context.elevatedUntil = Date.now() + 60_000;
    context.stepUp = { token: 'held-proof', expiresAt: Date.now() + 60_000 };
    context.enrollment = { kind: 'totp', challengeId: 'c-1', expiresAt: Date.now() + 60_000 };
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.strictEqual(error.code, 'Bff.SessionExpired');
    assert.strictEqual(error.status, 401);
    assert.deepEqual(Object.keys(context.cookies), [`${prefix}client`], 'the binding survives, the credentials do not');
    assert.isUndefined(context.refreshRetry);
    for (const name of identityContextFields) assert.isUndefined(context[name], name);
    assert.deepEqual(context.product, { mine: [], theme: null }, 'no sessionExpired hook: the product state resets');
  });
  assert.strictEqual(unauthorized.length, 1);
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh']);
});

test('a refresh the access policy refuses for a missing second factor names the cause to the page and to onUnauthorized', async () => {
  const ends: unknown[] = [];
  const mfa = () => tasselliSessionErrorResponse('Authentication.MfaLoginRequired');
  const lapsed = () => tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { session, run } = setup(
    {
      'POST /orders': [lapsed()],
      'GET /auth/identity/state': [lapsed()],
      'POST /auth/session/browser/refresh': [mfa(), mfa()],
    },
    { onUnauthorized: (_event, _context, end) => void ends.push(end) },
  );
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.deepEqual([error.code, error.status, error.params], ['Bff.SessionExpired', 401, { reason: 'Authentication.MfaLoginRequired' }]);
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.deepEqual(await session.readState(event, context), { status: 'anonymous', sessionError: 'expired-or-revoked', sessionErrorCode: 'Authentication.MfaLoginRequired' });
  });
  assert.deepEqual(ends, [{ code: 'Authentication.MfaLoginRequired' }, { code: 'Authentication.MfaLoginRequired' }]);
});

test('a refresh refused for any other cause keeps the plain expiry, with no code', async () => {
  const ends: unknown[] = [];
  const { session, run } = setup(
    { 'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession')], 'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidSession')] },
    { onUnauthorized: (_event, _context, end) => void ends.push(end) },
  );
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.deepEqual([error.code, error.params], ['Bff.SessionExpired', undefined]);
  });
  assert.deepEqual(ends, [{}]);
});

test('two concurrent requests of one browser refresh once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { session, run, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/session/browser/refresh': [
      async () => {
        await gate;
        return tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2' }) });
      },
    ],
    'GET /orders': [tasselliSessionResponse({ n: 1 }), tasselliSessionResponse({ n: 2 })],
  });
  await run(async (context) => {
    signedInJar(context, Date.now() - 1);
  });
  const first = run((context, event) => session.authenticatedUpstream(event, context, '/orders'));
  const second = run((context, event) => session.authenticatedUpstream(event, context, '/orders'));
  release();
  const results = await Promise.all([first, second]);
  // Each call read once after the one refresh; which of them reached the backend first is up to the scheduler.
  assert.sameDeepMembers(results.map((result) => result.data), [{ n: 1 }, { n: 2 }]);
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
          return tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() });
        },
        tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() }),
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
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.CsrfRejected'), tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-r' }), { cookies: tasselliGrantCookies() })],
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
    'GET /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession'), tasselliSessionResponse({ ok: true }), tasselliSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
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
    assert.strictEqual(state.identity.userId, tasselliTestUserId);
    assert.strictEqual(state.identity.session.assurance, 'primary');
    assert.deepEqual(state.identity.product, { locale: 'de', plan: 'x' });
    assert.notProperty(state.identity, 'tenants', 'tenants stay out of the Kit state');
    assert.strictEqual(context.elevatedUntil, Date.parse(until));
    assert.strictEqual(context.preferredLocale, 'de');
  });
});

test('a state read hands the saved language to the render in progress', async () => {
  const { session, run } = setup(
    { 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [stateAnswer({ product: { locale: 'de' } })] },
    { preferredLocale: (product) => (product as { locale?: string }).locale },
  );
  const adopted: unknown[] = [];
  await run(async (context, event) => {
    (event.locals as { adoptPresentation?: unknown }).adoptPresentation = (preferred: unknown) => adopted.push(preferred);
    signedInJar(context);
    await session.readState(event, context);
  });
  assert.deepEqual(adopted, [{ locale: 'de' }]);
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
    await session.readState(later(event), context);
    assert.notProperty(context, 'preferredLocale');
  });
});

test('readState fails closed on a malformed state, a product the validator refuses and a missing envelope', async () => {
  for (const answer of [
    stateAnswer({ version: 1 }),
    stateAnswer({ userId: '' }),
    stateAnswer({ session: { authenticatedAt: 'yesterday' } }),
    stateAnswer({ factors: { password: 'yes', totp: false, passkeys: 0, recoveryCodes: false } }),
    stateAnswer({ product: { bad: true } }),
    tasselliSessionResponse(tasselliAuthenticationState()),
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
  const { session, run, calls } = setup({ 'GET /auth/identity/state': [tasselliErrorResponse('Authentication.Unauthorized', { status: 401 })] });
  await run(async (context, event) => {
    accessOnlyJar(context);
    context.product = { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 't' }], theme: 'dark' };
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
  const lapsed = () => tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { session, run, calls, unauthorized } = setup({
    'GET /auth/identity/state': [lapsed(), stateAnswer(), lapsed()],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() }), tasselliSessionErrorResponse('Authentication.InvalidSession')],
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    assert.deepEqual(await session.readState(later(event), context), { status: 'anonymous', sessionError: 'expired-or-revoked' });
    assert.notProperty(context.cookies, `${prefix}refresh`);
  });
  assert.strictEqual(unauthorized.length, 1);
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/session/browser/refresh', 'GET /auth/identity/state', 'GET /auth/identity/state', 'POST /auth/session/browser/refresh']);
});

test('readState reports a backend failure as unavailable, with the retry deadline of a rate limit', async () => {
  const { session, run } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [tasselliErrorResponse('Authentication.AttemptsExceeded', { status: 429, retryAfterSeconds: 30 }), new Response('down', { status: 503 })],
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
    'GET /auth/identity/state': [stateAnswer(), tasselliErrorResponse('Authentication.Unauthorized', { status: 401 }), tasselliErrorResponse('Authentication.AttemptsExceeded', { status: 429, retryAfterSeconds: 12 })],
  });
  await run(async (context, event) => {
    accessOnlyJar(context);
    assert.strictEqual((await session.currentAuth(event, context)).userId, tasselliTestUserId);
    const anonymous = await rejected(session.currentAuth(later(event), context));
    assert.deepEqual([anonymous.code, anonymous.status], ['Bff.SignInRequired', 401]);
    const limited = await rejected(session.currentAuth(later(event), context));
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
    const result = await session.establishSession(event, context, tasselliLoginSignedIn({ csrfToken: 'csrf-login', session: { userId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b' } }));
    assert.notStrictEqual(await layer.csrfToken(event, context), csrf, 'a new synchronizer token');
    assert.isUndefined(context.loginStep);
    assert.strictEqual(context.backendCsrf, 'csrf-login');
    assert.isUndefined(context.stepUp);
    assert.isUndefined(context.receipts);
    assert.isUndefined(context.elevatedUntil);
    assert.isUndefined(context.preferredLocale, 'the language of an unknown previous person is not kept');
    assert.strictEqual(context.authReturn, 'orders', 'kept for the redirect after login');
    assert.deepEqual(context.product, { mine: [], theme: null });
    return result;
  });
  assert.deepEqual(outcome, { status: 'signedIn', userId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b' });
  assert.notStrictEqual(browserId(), before, 'the browser moved to a new context id');
  assert.strictEqual(events.at(-1)!.cookieWrites.at(-1)!.name, '__Host-app-context');
});

test('a grant without status (passkey login) also signs in', async () => {
  const { session, run } = setup({});
  await run(async (context, event) => {
    signedInJar(context);
    assert.deepEqual(await session.establishSession(event, context, tasselliSessionGrant({ session: { userId: '3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d' } })), { status: 'signedIn', userId: '3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d' });
  });
});

test('a grant naming a subject that is not a lowercase Guid is a backend fault: its session is dropped and nothing rotates', async () => {
  for (const userId of ['u3', '3A4B5C6D-7E8F-4A0B-9C1D-2E3F4A5B6C7D', 42]) {
    const { session, layer, run } = setup({});
    await run(async (context, event) => {
      context.product.theme = 'dark';
      signedInJar(context);
      const csrf = await layer.csrfToken(event, context);
      const error = await rejected(session.establishSession(event, context, tasselliSessionGrant({ session: { userId } })));
      assert.strictEqual(error.code, 'Bff.InvalidBackendResponse', String(userId));
      assert.deepEqual(context.cookies, {}, 'no backend session stays under the pre-login id');
      assert.isUndefined(context.rotation);
      assert.strictEqual(await layer.csrfToken(event, context), csrf);
      assert.strictEqual(context.product.theme, 'dark', 'no sign-in reached the product');
    });
  }
});

test('a legacy login answer whose subject is not a lowercase Guid is refused before any exchange', async () => {
  const { session, run } = setup({});
  await run(async (context, event) => {
    assert.strictEqual((await rejected(session.establishSession(event, context, { userId: 'u9', proof: 'login-proof' }))).code, 'Bff.InvalidBackendResponse');
    assert.isUndefined(context.loginRetry);
  });
});

test('a signed-in answer that left no session cookie is a backend fault and rotates nothing', async () => {
  const { session, layer, run } = setup({});
  await run(async (context, event) => {
    context.product.theme = 'dark';
    const csrf = await layer.csrfToken(event, context);
    assert.strictEqual((await rejected(session.establishSession(event, context, tasselliLoginSignedIn()))).code, 'Bff.InvalidBackendResponse');
    assert.strictEqual(await layer.csrfToken(event, context), csrf);
    assert.strictEqual(context.product.theme, 'dark');
  });
});

test('a second-factor answer is validated and held as pending', async () => {
  const { session, run } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [tasselliErrorResponse('Authentication.Unauthorized', { status: 401 })],
  });
  await run(async (context, event) => {
    const far = new Date(Date.now() + 3_600_000).toISOString();
    const outcome = await session.establishSession(event, context, tasselliLoginSecondFactor({ continuation: 'cont', methods: ['totp', 'passkey'], expiresAt: far }));
    assert.strictEqual(outcome.status, 'secondFactorRequired');
    assert.strictEqual(context.pending?.kind, 'second-factor');
    assert.strictEqual(context.pending?.continuation, 'cont');
    assert.isAtMost(context.pending!.expiresAt, Date.now() + 5 * 60_000, 'capped at 5 minutes');
    const state = await session.readState(event, context);
    assert.deepEqual(state, { status: 'second-factor-required', methods: ['totp', 'passkey'], expiresAt: context.pending!.expiresAt });
    // A method the Kit does not speak (Tasselli 0.35's device key, for a native client) is left out.
    await session.establishSession(event, context, tasselliLoginSecondFactor({ methods: ['deviceKey', 'totp', 'recovery'] }));
    assert.deepEqual(context.pending?.methods, ['totp', 'recovery']);
    for (const bad of [
      tasselliLoginSecondFactor({ methods: ['sms'] }),
      tasselliLoginSecondFactor({ methods: ['deviceKey'] }),
      tasselliLoginSecondFactor({ methods: ['totp', 7] as never }),
      tasselliLoginSecondFactor({ methods: ['totp', 'deviceKey', 'deviceKey'] }),
      tasselliLoginSecondFactor({ methods: ['totp', 'totp'] }),
      tasselliLoginSecondFactor({ methods: [] }),
      tasselliLoginSecondFactor({ expiresAt: new Date(Date.now() - 1).toISOString() }),
      tasselliLoginSecondFactor({ continuation: '' }),
      { status: 'unknown' },
      null,
    ]) {
      assert.strictEqual((await rejected(session.establishSession(event, context, bad))).code, 'Bff.InvalidBackendResponse');
    }
  });
});

test('a login offers the approval in the app only while both its routes are served', async () => {
  const begin = { method: 'POST' as const, path: /^\/auth\/identity\/login\/browser\/second-factor\/device-key-approval$/ };
  const complete = { method: 'POST' as const, path: /^\/auth\/identity\/login\/browser\/second-factor\/device-key-approval\/complete$/ };
  for (const [routes, served] of [[[begin, complete], true], [[begin], false], [[], false]] as const) {
    const { session, run } = setup({}, { transport: { config, send: fakeSend(async () => new Response()).send, routes: [...routes] } });
    await run(async (context, event) => {
      await session.establishSession(event, context, tasselliLoginSecondFactor({ methods: ['deviceKeyApproval', 'recovery'] }));
      assert.deepEqual(context.pending?.methods, served ? ['deviceKeyApproval', 'recovery'] : ['recovery']);
      const only = session.establishSession(event, context, tasselliLoginSecondFactor({ methods: ['deviceKeyApproval'] }));
      if (served) assert.strictEqual((await only).status, 'secondFactorRequired');
      else assert.strictEqual((await rejected(only)).code, 'Bff.InvalidBackendResponse');
    });
  }
});

test('a legacy proof is exchanged with a checkpointed request id that a retry reuses', async () => {
  const { session, run, requests, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/session/browser/login': [new Response('down', { status: 503 }), tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-l', session: { userId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a' } }), { cookies: [...tasselliGrantCookies(), client('binding-2')] })],
  });
  await run(async (context, event) => {
    const error = await rejected(session.establishSession(event, context, { userId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a', proof: 'login-proof' }));
    assert.strictEqual(error.code, 'Backend.RequestFailed');
    assert.strictEqual(context.loginRetry?.proof, 'login-proof');
  });
  const outcome = await run(async (context, event) => {
    const result = await session.completeSession(event, context);
    assert.strictEqual(context.backendCsrf, 'csrf-l', 'the grant token is adopted after the rotated binding dropped the old one');
    assert.isUndefined(context.loginRetry);
    return result;
  });
  assert.deepEqual(outcome, { status: 'signedIn', userId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a' });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/session/browser/login', 'POST /auth/session/browser/login']);
  const [first, second] = await Promise.all([requests[1]!.json(), requests[2]!.json()]) as { requestId: string; userId: string; proof: string }[];
  assert.strictEqual(second!.requestId, first!.requestId);
  assert.deepEqual({ userId: first!.userId, proof: first!.proof }, { userId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a', proof: 'login-proof' });
  const expired = await rejected(run((context, event) => session.completeSession(event, context)));
  assert.deepEqual([expired.code, expired.status], ['Bff.LoginExpired', 409]);
});

test('a login the access policy refuses drops the held proof; an unreadable policy keeps it for a resend', async () => {
  const userId = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
  for (const [code, status, kept] of [
    ['Authentication.AccessDenied', 403, false],
    ['Authentication.MfaSetupRequired', 403, false],
    ['Authentication.MfaLoginRequired', 401, false],
    ['Authentication.AccessPolicyUnavailable', 503, true],
  ] as const) {
    const { session, run, calls } = setup({
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/session/browser/login': [tasselliSessionErrorResponse(code, { status })],
    });
    await run(async (context, event) => {
      const error = await rejected(session.establishSession(event, context, { userId, proof: 'login-proof' }));
      assert.deepEqual([error.code, error.status, error.source], [code, status, 'backend'], code);
      assert.strictEqual(context.loginRetry?.proof, kept ? 'login-proof' : undefined, code);
      assert.isFalse(session.strategy.inspect(event, context).refreshable, 'no session came of it');
    });
    assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/session/browser/login'], code);
  }
});

test('a session login refused for a factor that lives in another client\'s app names it in params.reason', async () => {
  const userId = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
  for (const [body, reason] of [
    [{ code: 'Authentication.MfaSetupRequired', factorElsewhere: true, traceId: 'a'.repeat(32) }, 'factorElsewhere'],
    [{ code: 'Authentication.MfaSetupRequired', traceId: 'a'.repeat(32) }, undefined],
    [{ code: 'Authentication.MfaSetupRequired', factorElsewhere: 'true', traceId: 'a'.repeat(32) }, undefined],
    [{ code: 'Authentication.AccessDenied', factorElsewhere: true, traceId: 'a'.repeat(32) }, undefined],
  ] as const) {
    const { session, run } = setup({
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/session/browser/login': [tasselliSessionResponse(body, { status: 403 })],
    });
    await run(async (context, event) => {
      const error = await rejected(session.establishSession(event, context, { userId, proof: 'login-proof' }));
      assert.deepEqual([error.code, error.status, error.params?.reason], [body.code, 403, reason], JSON.stringify(body));
      assert.isUndefined(context.loginRetry, 'the held proof is dropped');
    });
  }
});

test('a refresh refused with MfaLoginRequired ends the session: the person signs in again with a factor', async () => {
  const { session, run, calls, unauthorized } = setup({
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.MfaLoginRequired')],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.deepEqual([error.code, error.status], ['Bff.SessionExpired', 401]);
    assert.deepEqual(Object.keys(context.cookies), [`${prefix}client`]);
    assert.isUndefined(context.refreshRetry);
  });
  assert.strictEqual(unauthorized.length, 1);
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh']);
});

test('a refresh the access policy cannot judge (503) keeps the credentials and the request id for the next try', async () => {
  const { session, run, calls } = setup({
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.AccessPolicyUnavailable', { status: 503 })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.deepEqual([error.code, error.status, error.source], ['Authentication.AccessPolicyUnavailable', 503, 'backend']);
    assert.strictEqual(context.cookies[`${prefix}refresh`]?.value, 'r1', 'nothing rotated, nothing dropped');
    assert.isString(context.refreshRetry, 'the same request id goes out again');
  });
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh']);
});

// Tasselli 0.39's `EvaluateEveryRequest`: any signed-in request can be refused without the session being over. The session
// scheme writes the flat body, a route with Tasselli's denials the envelope.
const requestRefusals = [
  ['Authentication.AccessDenied', 403],
  ['Authentication.AccessPolicyUnavailable', 503],
].flatMap(([code, status]) => [tasselliSessionErrorResponse, tasselliErrorResponse].map((body) => ({ code: code as string, status: status as number, answer: () => body(code as string, { status: status as number }) })));

test('a request the access policy refuses passes with its code, refreshes nothing and leaves the session working', async () => {
  for (const { code, status, answer } of requestRefusals) {
    const { session, run, calls, unauthorized } = setup({
      'POST /orders': [answer(), tasselliSuccessResponse({ id: 1 })],
      'GET /orders': [answer(), tasselliSuccessResponse([])],
    });
    await run(async (context, event) => {
      signedInJar(context);
      const held = structuredClone(context.cookies);
      const write = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} }));
      assert.deepEqual([write.code, write.status, write.source], [code, status, 'backend']);
      const read = await rejected(session.call(event, context, '/orders'));
      assert.deepEqual([read.code, read.status, read.source], [code, status, 'backend']);
      assert.deepEqual(context.cookies, held, code);
      assert.strictEqual((await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} })).status, 200);
      assert.strictEqual((await session.call(event, context, '/orders')).status, 200);
    });
    assert.deepEqual(unauthorized, [], code);
    assert.deepEqual(calls(), ['POST /orders', 'GET /orders', 'POST /orders', 'GET /orders'], code);
  }
});

test('a state read the access policy refuses is unavailable with its code, and the next one finds the same session', async () => {
  for (const { code, status, answer } of requestRefusals) {
    const { session, run, calls, unauthorized } = setup({ 'GET /auth/identity/state': [answer(), stateAnswer()] });
    await run(async (context, event) => {
      signedInJar(context);
      context.subject = tasselliTestUserId;
      context.product = { mine: [], theme: 'dark' };
      const held = structuredClone(context.cookies);
      assert.deepEqual(await session.readState(event, context), { status: 'unavailable', error: { code, status } });
      assert.deepEqual([context.cookies, context.subject, context.product.theme], [held, tasselliTestUserId, 'dark'], code);
      assert.strictEqual((await session.readState(later(event), context)).status, 'authenticated');
    });
    assert.deepEqual(unauthorized, [], code);
    assert.deepEqual(calls(), ['GET /auth/identity/state', 'GET /auth/identity/state'], code);
  }
});

test('currentAuth and the session revoke answer an access refusal as it is; any other unavailable state stays 503 Bff.BackendUnavailable', async () => {
  const other = '22222222-2222-4222-8222-222222222222';
  for (const { code, status, answer } of requestRefusals) {
    const { session, run, calls, unauthorized } = setup({ 'GET /auth/identity/state': [answer(), answer(), stateAnswer()] });
    await run(async (context, event) => {
      signedInJar(context);
      const held = structuredClone(context.cookies);
      const refused = await rejected(session.currentAuth(event, context));
      assert.deepEqual([refused.code, refused.status, refused.source], [code, status, 'backend']);
      const revoke = await rejected(session.revokeSession!(later(event), context, other));
      assert.deepEqual([revoke.code, revoke.status], [code, status]);
      assert.deepEqual(context.cookies, held, code);
      assert.strictEqual((await session.currentAuth(later(event), context)).userId, tasselliTestUserId, 'the same session, from an allowed place');
    });
    assert.deepEqual(unauthorized, [], code);
    assert.notInclude(calls(), 'POST /auth/session/browser/refresh', code);
  }
  // Another refusal, and one of the two codes with the other's status.
  for (const [code, status] of [['Authentication.SessionRestricted', 403], ['Authentication.AccessPolicyUnavailable', 403], ['Authentication.AccessDenied', 503]] as const) {
    const { session, run } = setup({ 'GET /auth/identity/state': [tasselliSessionErrorResponse(code, { status })] });
    await run(async (context, event) => {
      signedInJar(context);
      const failed = await rejected(session.currentAuth(event, context));
      assert.deepEqual([failed.code, failed.status, failed.source], ['Bff.BackendUnavailable', 503, 'bff'], `${status} ${code}`);
    });
  }
});

test('only the state read and the calls a page makes on its own mark a refused place; any other call says nothing of it', async () => {
  // A host before 0.39 answers the code to a step-up or a tenant entry, and any host to the state of a tenant the person is
  // not in: it refreshes the session from there as before.
  const tenant = '33333333-3333-4333-8333-333333333333';
  const denied = () => tasselliErrorResponse('Authentication.AccessDenied', { status: 403 });
  const routes = (by: string) => ({
    'GET /auth/identity/state': [denied()],
    [`GET /auth/identity/state?tenantId=${tenant}`]: [denied()],
    'POST /orders': [...(by === 'tenant' ? [] : [denied()]), tasselliSuccessResponse({})],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })],
  });
  for (const [by, marked] of [['person', false], ['page', true], ['state', true], ['tenant', false]] as const) {
    const { session, run, calls } = setup(routes(by));
    await run(async (context, event) => {
      signedInJar(context);
      const send = (extra: object = {}) => session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {}, ...extra });
      if (by === 'state') await session.readState(event, context);
      else if (by === 'tenant') await session.readState(event, context, { tenantId: tenant });
      else assert.strictEqual((await rejected(send(by === 'page' ? background : {}))).code, 'Authentication.AccessDenied');
      assert.strictEqual('accessRefused' in context, marked, by);
      context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 20_000;
      const before = calls().length;
      if (marked) assert.strictEqual((await rejected(send(background))).status, 403);
      else await send(background);
      assert.strictEqual(calls().slice(before).includes('POST /auth/session/browser/refresh'), !marked, by);
    });
  }
});

test('signOut logs out upstream, forgets the session and keeps only person-scoped product state', async () => {
  const { session, layer, run, calls, requests } = setup({
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null, { cookies: [tasselliCookieDeletion(`${prefix}access`), tasselliCookieDeletion(`${prefix}refresh`), tasselliCookieDeletion(`${prefix}client`)] })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    context.product = { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 't' }], theme: 'dark' };
    context.authReturn = 'orders';
    context.pending = { kind: 'x', expiresAt: Date.now() + 60_000 };
    const csrf = await layer.csrfToken(event, context);
    await session.signOut(event, context);
    assert.deepEqual(context.cookies, {});
    assert.isUndefined(context.backendCsrf);
    assert.isUndefined(context.authReturn);
    assert.isUndefined(context.pending);
    assert.deepEqual(context.product, { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 't' }], theme: null });
    assert.notStrictEqual(await layer.csrfToken(event, context), csrf);
  });
  assert.deepEqual(calls(), ['POST /auth/session/browser/logout']);
  assert.isNull(requests[0]!.headers.get('content-type'), 'logout has no body');
  assert.strictEqual(requests[0]!.headers.get('x-session-csrf'), 'csrf-1');
});

test('signOut forgets a session the backend no longer knows, but not one it could not reach', async () => {
  const { session, run } = setup({
    'POST /auth/session/browser/logout': [tasselliSessionErrorResponse('Authentication.ClientRejected'), tasselliSessionErrorResponse('Authentication.ClientRejected'), new Response('down', { status: 503 })],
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

test('listSessions reads the typed list; revokeSession revokes another session and signs out the current one', async () => {
  const other = '3d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a';
  const current = (tasselliAuthenticationState() as { session: { id: string } }).session.id;
  const entry = { id: other, profile: 'native', clientId: 'mobile', createdAt: '2026-12-01T09:00:00Z', lastRefreshedAt: '2026-12-01T09:00:00Z', absoluteExpiresAt: '2026-12-31T09:00:00Z', refreshExpiresAt: '2026-12-15T09:00:00Z', persistent: false, current: false, impersonation: false, loginInformation: null };
  const { session, run, calls } = setup({
    'GET /auth/session/browser/sessions': [Response.json({ sessions: [entry] })],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    [`POST /auth/session/browser/revoke/${other}`]: [tasselliSessionResponse(null)],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null)],
  });
  await run(async (context, event) => {
    signedInJar(context);
    assert.deepEqual((await session.listSessions!(event, context)).sessions, [entry]);
    assert.deepEqual(await session.revokeSession!(event, context, other), { signedOut: false });
    assert.property(context.cookies, `${prefix}access`);
    const refused = await session.revokeSession!(event, context, 'not-a-guid').catch((error: unknown) => error);
    assert.deepEqual([(refused as AppError).code, (refused as AppError).status], ['Bff.InvalidInput', 400]);
    assert.deepEqual(await session.revokeSession!(event, context, current), { signedOut: true });
    assert.deepEqual(context.cookies, {});
  });
  assert.deepEqual(calls(), ['GET /auth/session/browser/sessions', 'GET /auth/identity/state', `POST /auth/session/browser/revoke/${other}`, 'GET /auth/identity/state', 'POST /auth/session/browser/logout']);
});

test('sealedContext owns the session list and the revoke-by-id routes, and a custom path moves them', () => {
  const routes = sealedContext({ paths: { sessions: '/auth/s/list', revokeSession: '/auth/s/end' } }).routes;
  const owns = (method: string, path: string) => routes.some((route) => route.method === method && route.path.test(path));
  assert.isTrue(owns('GET', '/auth/s/list'));
  assert.isTrue(owns('POST', '/auth/s/end/3d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a'));
  assert.isFalse(owns('POST', '/auth/s/end/3D2C1B0A-9F8E-4D7C-8B6A-5F4E3D2C1B0A'));
  assert.isFalse(owns('POST', '/auth/s/end/x/../revoke-all'));
  assert.isFalse(owns('GET', '/auth/session/browser/sessions'));
});

test('revokeAll ends this session too; revokeOthers keeps it', async () => {
  const { session, run, calls, requests } = setup({
    'POST /auth/session/browser/revoke-others': [tasselliSessionResponse(null)],
    'POST /auth/session/browser/revoke-all': [tasselliSessionResponse(null)],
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
  assert.isNull(requests[1]!.headers.get('x-tasselli-step-up'), 'a held proof goes only through /elevation');
});

test('the strategy routes are registered; product routes stay the product list', async () => {
  const { session, run } = setup({});
  await run(async (context, event) => {
    assert.strictEqual((await rejected(session.upstream(event, context, '/auth/session/browser/revoke/abc', { method: 'POST' }))).code, 'Bff.RouteRejected');
  });
});

test('a refresh rewrites the client cookie but keeps the binding: the CSRF token and a held proof survive', async () => {
  const { session, run } = setup({
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-r' }), { cookies: tasselliGrantCookies({ client: 'binding-rewritten' }) })],
    'POST /orders': [tasselliSessionResponse({})],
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

test('the grant of an enrollment that raised the session rewrites the cookies but keeps the binding: the CSRF token survives', async () => {
  const changes: string[] = [];
  const { session, run } = setup(
    { 'POST /auth/identity/factors/totp/enrollment/complete': [tasselliSessionResponse({ signInAgainForMfa: false }, { cookies: tasselliGrantCookies({ access: 'a2', refresh: 'r2', client: 'binding-rewritten' }) })] },
    { onBindingChange: (_event, _context, change) => changes.push(change.path) },
  );
  await run(async (context, event) => {
    signedInJar(context);
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
    const before = session.strategy.binding?.(event, context);
    await session.authenticatedUpstream(event, context, '/auth/identity/factors/totp/enrollment/complete', { method: 'POST', body: { code: '123456' } });
    assert.strictEqual(context.cookies[`${prefix}refresh`]?.value, 'r2');
    assert.strictEqual(session.strategy.binding?.(event, context), before, 'the binding id survives the resealed cookie');
    assert.strictEqual(context.backendCsrf, 'csrf-1');
    assert.deepEqual(changes, []);
  });
});

test('a product route ending like an enrollment completion still counts a rewritten client cookie as a new binding', async () => {
  const changes: string[] = [];
  const { session, run } = setup(
    { 'POST /orders/factors/totp/enrollment/complete': [tasselliSessionResponse({}, { cookies: tasselliGrantCookies({ access: 'a2', refresh: 'r2', client: 'binding-rewritten' }) })] },
    { onBindingChange: (_event, _context, change) => changes.push(change.path) },
  );
  await run(async (context, event) => {
    signedInJar(context);
    context.backendCsrf = 'csrf-1';
    context.backendCsrfAt = Date.now();
    const before = session.strategy.binding?.(event, context);
    await session.authenticatedUpstream(event, context, '/orders/factors/totp/enrollment/complete', { method: 'POST', body: {} });
    assert.notStrictEqual(session.strategy.binding?.(event, context), before);
    assert.deepEqual(changes, ['/orders/factors/totp/enrollment/complete']);
  });
});

test('ASP.NET Core and runtime bridge nonce cookies with data-protected names are kept', async () => {
  const tail = 'CfDJ8' + 'Ab9_-'.repeat(60);
  const names = [`.AspNetCore.OpenIdConnect.Nonce.${tail}`, `__Host-tasselli.external.nonce.${tail}`, `.AspNetCore.Correlation.${tail}`];
  const { session, run } = setup({ 'GET /orders': [tasselliSessionResponse({}, { cookies: names.map((name) => tasselliCookie(name, 'N', { maxAge: 900 })) })] });
  await run(async (context, event) => {
    await session.upstream(event, context, '/orders');
    assert.sameMembers(Object.keys(context.cookies), names);
  });
});

test('a superseded refresh ends the session instead of retrying the same request id forever', async () => {
  const { session, run, unauthorized } = setup({ 'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.RefreshSuperseded')] });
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
    'POST /orders': [tasselliSessionErrorResponse('Authentication.ClientRejected'), tasselliSessionResponse({ ok: true })],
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
      await session.establishSession(event, context, tasselliLoginSignedIn());
    });
    assert.fail('the hook throws');
  } catch (error) {
    assert.match(String(error), /product bug/);
  }
  assert.isFalse(store.records.has(await recordName(before)), 'the grant was not stored under the old id');
  const after = event.cookieWrites.at(-1)!.value!;
  assert.notStrictEqual(after, before);
  assert.isTrue(store.records.has(await recordName(after)));
});

test('a product hook that throws keeps no state of the previous person, and the listeners are told', async () => {
  const theirs = () => ({ mine: [{ userId: tasselliTestUserId, text: 'note' }], theme: 'dark' });
  const broken = () => { throw new Error('product bug'); };
  const failing = defineProductContext<Drafts>({ ...drafts, on: { signIn: broken, signOut: broken, revokeAll: broken, sessionExpired: broken, noSession: broken } });
  const other = '0198c0de-0000-7000-8000-00000000beef';
  const anonymousError = () => tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 });
  type Case = [name: string, event: string, routes: Record<string, Handler[]>, act: (session: ReturnType<typeof setup>['session'], event: TestRequestEvent, context: Ctx) => Promise<unknown>, prepare?: (context: Ctx) => void];
  const cases: Case[] = [
    ['a sign-in', 'signIn', {}, (session, event, context) => session.establishSession(event, context, tasselliLoginSignedIn())],
    ['a sign-out', 'signOut', { 'POST /auth/session/browser/logout': [tasselliSessionResponse(null, {})] }, (session, event, context) => session.signOut(event, context)],
    ['a revoke-all', 'revokeAll', { 'POST /auth/session/browser/revoke-all': [tasselliSessionResponse(null, {})] }, (session, event, context) => session.revokeAll(event, context)],
    ['an expiry', 'sessionExpired', { 'GET /auth/identity/state': [anonymousError()], 'POST /auth/session/browser/refresh': [anonymousError()] }, (session, event, context) => session.readState(event, context)],
    ['a state without a session', 'noSession', {}, (session, event, context) => session.readState(event, context), (context) => void (context.cookies = {})],
    ['a state of another person', 'sessionExpired', { 'GET /auth/identity/state': [stateAnswer({ userId: other })] }, (session, event, context) => session.readState(event, context)],
    ['a refused state', 'sessionExpired', { 'GET /auth/identity/state': [tasselliSuccessResponse({ status: 'odd' })] }, (session, event, context) => session.readState(event, context)],
  ];
  for (const [name, told, routes, act, prepare] of cases) {
    const { session, run, unauthorized } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], ...routes }, { product: failing });
    const heard: string[] = [];
    identityListeners.get(session)!.add((_event, context, event) => void heard.push(`${event} ${(context as Ctx).product.theme}`));
    await run(async (context) => {
      signedInJar(context);
      prepare?.(context);
      context.subject = tasselliTestUserId;
      context.product = theirs();
    });
    let failure: unknown;
    await run((context, event) => act(session, event, context)).catch((error: unknown) => (failure = error));
    assert.match(String(failure), /product bug/, `${name}: the failure still reaches the caller`);
    assert.deepEqual(heard, [`${told} null`], `${name}: told once, with nothing of the previous person`);
    const kept = await run(async (context) => ({ product: context.product, held: context.heldProduct, subject: context.subject }));
    assert.deepEqual(kept.product, { mine: [], theme: null }, name);
    assert.notInclude(JSON.stringify(kept.held ?? null), 'note', name);
    if (name === 'a state of another person') assert.strictEqual(kept.subject, other);
    if (name === 'a refused state') assert.isUndefined(kept.subject);
    if (name === 'an expiry') assert.deepEqual(unauthorized, ['none'], 'the product still hears of the expiry');
  }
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
    const grant = { session: tasselliSessionInfo({ userId: '7a6b5c4d-3e2f-4109-8a7b-6c5d4e3f2a1b', actor: { userId: 'staff' } }), csrfToken: 'csrf-imp' };
    const result = await session.establishSession(event, context, grant);
    assert.strictEqual(context.backendCsrf, 'csrf-imp');
    assert.deepEqual(context.product, { mine: [], theme: null });
    return result;
  });
  assert.deepEqual(outcome, { status: 'signedIn', userId: '7a6b5c4d-3e2f-4109-8a7b-6c5d4e3f2a1b' });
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
  const lapsed = () => tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
  const { session, run, calls } = setup({
    'GET /auth/identity/state': [lapsed(), stateAnswer()],
    'POST /auth/session/browser/refresh': [
      tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() }),
      tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() }),
    ],
    'GET /orders': [lapsed(), tasselliSessionResponse({ ok: true })],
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
  const lapsed = () => tasselliErrorResponse('Authentication.InvalidSession', { status: 401 });
  const grant = () => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() });
  const { session, run, calls } = setup({
    'GET /auth/identity/state': [lapsed(), stateAnswer(), lapsed()],
    'POST /auth/session/browser/refresh': [grant(), grant()],
    'GET /orders': [lapsed(), tasselliSessionResponse({ ok: true }), lapsed()],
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

// The value of GET /auth/identity/state as the real Tasselli 0.29.0 contract host answered it (AuthenticationStateV2,
// System.Text.Json): Guids in lowercase "D", seven-digit-or-less fractions with an offset, password after product, no
// actor member outside impersonation. The second carries an elevation window.
const capturedState = {
  version: 2,
  userId: '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f',
  authority: 'contract',
  session: {
    id: 'aab1394a-85d8-421c-898a-c3d3e23f39b9',
    assurance: 'primary',
    authenticatedAt: '2026-11-26T23:44:00.821557+00:00',
    absoluteExpiresAt: '2026-12-26T23:44:01.029041+00:00',
    restriction: null,
    elevation: null,
  },
  degradedRecovery: false,
  factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false },
  mfa: { required: false, setupRequired: false, enforceFrom: null, allowedFactors: ['totp', 'passkey'] },
  loginMethods: ['password', 'externalProvider', 'emailLink'],
  stepUp: { assurance: 'primary', methods: ['primary'] },
  reauthentication: { password: true, providers: [] },
  tenants: [],
  tenantsTruncated: false,
  product: null,
  password: { changeRequired: false, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } },
};
const capturedElevation = { assurance: 'primary', method: 'primary', expiresAt: '2026-11-26T23:51:31.229152+00:00' };
const actorId = '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b';
const withState = (patch: (state: Record<string, any>) => void) => {
  const state = structuredClone(capturedState) as Record<string, any>;
  patch(state);
  return state;
};

test('the captured Tasselli 0.29 state parses with every member kept: subject, session, restriction, elevation, password, MFA', () => {
  const plain = parseAuthenticationState(capturedState);
  assert.strictEqual(plain.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  assert.strictEqual(plain.session.id, 'aab1394a-85d8-421c-898a-c3d3e23f39b9');
  assert.deepEqual(plain.password, capturedState.password);
  assert.deepEqual(plain.mfa, capturedState.mfa);
  assert.notProperty(plain, 'actor', 'no actor member, no actor');
  assert.notProperty(plain, 'tenants');
  const elevated = parseAuthenticationState(withState((state) => (state.session.elevation = capturedElevation)));
  assert.deepEqual(elevated.session.elevation, capturedElevation);
  const restricted = parseAuthenticationState(
    withState((state) => {
      state.session.restriction = { kind: 'passwordChangeRequired', expiresAt: '2026-11-27T00:44:00+00:00' };
      state.password.changeRequired = true;
      state.mfa = { required: true, setupRequired: true, enforceFrom: '2026-12-01T00:00:00+00:00', allowedFactors: ['passkey'] };
      state.actor = { userId: actorId };
    }),
  );
  assert.deepEqual(restricted.session.restriction, { kind: 'passwordChangeRequired', expiresAt: '2026-11-27T00:44:00+00:00' });
  assert.isTrue(restricted.password?.changeRequired);
  assert.deepEqual(restricted.mfa, { required: true, setupRequired: true, enforceFrom: '2026-12-01T00:00:00+00:00', allowedFactors: ['passkey'] });
  assert.deepEqual(restricted.actor, { userId: actorId });
});

test('the access member of Tasselli 0.34 parses with its zone and reason, and stays absent without one', () => {
  assert.notProperty(parseAuthenticationState(capturedState), 'access');
  const inside = parseAuthenticationState(withState((state) => (state.access = { zone: { id: 'main-office', displayName: 'Main office' }, reason: null })));
  assert.deepEqual(inside.access, { zone: { id: 'main-office', displayName: 'Main office' }, reason: null });
  const outside = parseAuthenticationState(withState((state) => (state.access = { zone: null, reason: 'outsideZone' })));
  assert.deepEqual(outside.access, { zone: null, reason: 'outsideZone' });
  // The host omits nothing it writes as null, but a client does not rely on it: a missing zone or reason is null.
  assert.deepEqual(parseAuthenticationState(withState((state) => (state.access = {}))).access, { zone: null, reason: null });
  const named = parseAuthenticationState(withState((state) => (state.access = { zone: { id: 'z'.repeat(64), displayName: 'd'.repeat(80) }, reason: 'unknownAddress', networks: ['10.0.0.0/8'] })));
  assert.notProperty(named.access, 'networks');
  assert.notProperty(named.access!.zone, 'networks');
});

test('session.endsAt and serverTime of Tasselli 0.40 are kept as the host writes them, absent on an older host, and refused as a redacted 502 when malformed', () => {
  const older = parseAuthenticationState(withState((state) => {
    delete state.serverTime;
    delete (state.session as Record<string, unknown>).endsAt;
  }));
  assert.notProperty(older, 'serverTime');
  assert.notProperty(older.session, 'endsAt');
  const endsAt = '2026-12-26T18:00:00.1234567+00:00';
  const serverTime = '2026-12-26T10:00:00.7654321+00:00';
  const parsed = parseAuthenticationState(withState((state) => {
    state.serverTime = serverTime;
    (state.session as Record<string, unknown>).endsAt = endsAt;
  }));
  assert.deepEqual([parsed.session.endsAt, parsed.serverTime], [endsAt, serverTime]);
  for (const value of [null, '', 'soon', '2026-12-26', '2026-12-26T10:00:00', 1_798_279_200_000, {}]) {
    for (const change of [(state: Record<string, unknown>) => (state.serverTime = value), (state: Record<string, unknown>) => ((state.session as Record<string, unknown>).endsAt = value)]) {
      let error: unknown;
      try {
        parseAuthenticationState(withState(change));
      } catch (caught) {
        error = caught;
      }
      assert.instanceOf(error, AppError, JSON.stringify(value));
      assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], JSON.stringify(value));
    }
  }
});

test('accountChange of Tasselli 0.36 is kept as the host writes it in FreshFactor mode, absent otherwise, and refused as a redacted 502 when malformed', () => {
  assert.notProperty(parseAuthenticationState(capturedState), 'accountChange');
  const change = { mode: 'freshFactor', removalLevel: 'matchRemoved', maximumAgeSeconds: 300 };
  assert.deepEqual(parseAuthenticationState(withState((state) => (state.accountChange = change))).accountChange, change);
  assert.deepEqual(parseAuthenticationState(withState((state) => (state.accountChange = { ...change, removalLevel: 'multiFactor', maximumAgeSeconds: 60, extra: 1 }))).accountChange, { mode: 'freshFactor', removalLevel: 'multiFactor', maximumAgeSeconds: 60 });
  const refused: unknown[] = [null, 'freshFactor', { ...change, mode: 'session' }, { ...change, removalLevel: 'phishingResistant' }, { ...change, maximumAgeSeconds: 0 }, { ...change, maximumAgeSeconds: 601 }, { ...change, maximumAgeSeconds: '300' }, { ...change, maximumAgeSeconds: 1.5 }];
  for (const value of refused) {
    let error: unknown;
    try {
      parseAuthenticationState(withState((state) => (state.accountChange = value)));
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, AppError, JSON.stringify(value));
    assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], JSON.stringify(value));
  }
});

test('mfa.recoveryReplacement is kept when true in a recovery session, dropped elsewhere and refused as a redacted 502 when it is no boolean', () => {
  assert.notProperty(parseAuthenticationState(capturedState).mfa, 'recoveryReplacement');
  const read = (degradedRecovery: boolean, recoveryReplacement: unknown) =>
    parseAuthenticationState(withState((state) => Object.assign(state, { degradedRecovery, mfa: { ...state.mfa, recoveryReplacement } }))).mfa;
  assert.propertyVal(read(true, true), 'recoveryReplacement', true);
  assert.notProperty(read(true, false), 'recoveryReplacement');
  assert.notProperty(read(false, true), 'recoveryReplacement');
  for (const value of ['true', 1, null]) {
    let error: unknown;
    try {
      read(true, value);
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, AppError, String(value));
    assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], String(value));
  }
});

test('mfa.factorElsewhere of Tasselli 0.35 is kept when true, dropped when false and refused as a redacted 502 otherwise', () => {
  assert.notProperty(parseAuthenticationState(capturedState).mfa, 'factorElsewhere');
  const elsewhere = parseAuthenticationState(withState((state) => Object.assign(state.mfa, { required: true, setupRequired: true, allowedFactors: ['deviceKey'], factorElsewhere: true })));
  assert.deepEqual(elsewhere.mfa, { required: true, setupRequired: true, enforceFrom: null, allowedFactors: ['deviceKey'], factorElsewhere: true });
  assert.notProperty(parseAuthenticationState(withState((state) => (state.mfa.factorElsewhere = false))).mfa, 'factorElsewhere');
  // The host writes it only in a SetupRequired session; outside one it is dropped.
  assert.notProperty(parseAuthenticationState(withState((state) => Object.assign(state.mfa, { setupRequired: false, factorElsewhere: true }))).mfa, 'factorElsewhere');
  for (const value of ['true', 1, null]) {
    let error: unknown;
    try {
      parseAuthenticationState(withState((state) => (state.mfa.factorElsewhere = value)));
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, AppError, String(value));
    assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], String(value));
  }
});

test('a malformed access member is refused as a redacted 502', () => {
  const refused: [string, unknown][] = [
    ['null access', withState((state) => (state.access = null))],
    ['access as text', withState((state) => (state.access = 'main-office'))],
    ['access as a list', withState((state) => (state.access = []))],
    ['zone as text', withState((state) => (state.access = { zone: 'main-office', reason: null }))],
    ['zone without an id', withState((state) => (state.access = { zone: { displayName: 'Main office' }, reason: null }))],
    ['zone with an empty id', withState((state) => (state.access = { zone: { id: '', displayName: 'Main office' }, reason: null }))],
    ['zone id of 65 characters', withState((state) => (state.access = { zone: { id: 'z'.repeat(65), displayName: 'Main office' }, reason: null }))],
    ['zone without a name', withState((state) => (state.access = { zone: { id: 'main-office' }, reason: null }))],
    ['zone name of 81 characters', withState((state) => (state.access = { zone: { id: 'main-office', displayName: 'd'.repeat(81) }, reason: null }))],
    ['zone name as a number', withState((state) => (state.access = { zone: { id: 'main-office', displayName: 7 }, reason: null }))],
    ['reason as a number', withState((state) => (state.access = { zone: null, reason: 7 }))],
    ['reason with spaces', withState((state) => (state.access = { zone: null, reason: 'outside zone' }))],
    ['empty reason', withState((state) => (state.access = { zone: null, reason: '' }))],
  ];
  for (const [label, value] of refused) {
    let error: unknown;
    try {
      parseAuthenticationState(value);
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, AppError, label);
    assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], label);
  }
});

test('the features member of Tasselli 0.34 parses its action confirmation flag and stays absent without one', () => {
  assert.notProperty(parseAuthenticationState(capturedState), 'features');
  assert.deepEqual(parseAuthenticationState(withState((state) => (state.features = { actionConfirmation: true }))).features, { actionConfirmation: true });
  assert.deepEqual(parseAuthenticationState(withState((state) => (state.features = { actionConfirmation: false }))).features, { actionConfirmation: false });
  // A flag the Kit does not read is dropped; a member that is absent reads as off.
  const other = parseAuthenticationState(withState((state) => (state.features = { actionConfirmation: true, somethingNew: true })));
  assert.deepEqual(other.features, { actionConfirmation: true });
  assert.deepEqual(parseAuthenticationState(withState((state) => (state.features = {}))).features, { actionConfirmation: false });
  // Written only when true; a false one is dropped.
  const keys = (idempotencyKey: unknown) => parseAuthenticationState(withState((state) => (state.features = { actionConfirmation: false, idempotencyKey }))).features;
  assert.deepEqual(keys(true), { actionConfirmation: false, idempotencyKey: true });
  assert.deepEqual(keys(false), { actionConfirmation: false });
});

test('a malformed features member is refused as a redacted 502', () => {
  const refused: [string, unknown][] = [
    ['null features', withState((state) => (state.features = null))],
    ['features as text', withState((state) => (state.features = 'actionConfirmation'))],
    ['features as a list', withState((state) => (state.features = []))],
    ['the flag as text', withState((state) => (state.features = { actionConfirmation: 'true' }))],
    ['the flag as a number', withState((state) => (state.features = { actionConfirmation: 1 }))],
    ['a null flag', withState((state) => (state.features = { actionConfirmation: null }))],
    ['the idempotency flag as text', withState((state) => (state.features = { actionConfirmation: true, idempotencyKey: 'true' }))],
  ];
  for (const [label, value] of refused) {
    let error: unknown;
    try {
      parseAuthenticationState(value);
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, AppError, label);
    assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], label);
  }
});

test('a v1, malformed or non-canonical state is refused as a redacted 502', () => {
  const refused: [string, unknown][] = [
    ['version 1', withState((state) => (state.version = 1))],
    ['no version', withState((state) => delete state.version)],
    ['uppercase subject', withState((state) => (state.userId = state.userId.toUpperCase()))],
    ['braced subject', withState((state) => (state.userId = `{${state.userId}}`))],
    ['subject without dashes', withState((state) => (state.userId = state.userId.replaceAll('-', '')))],
    ['free-text subject (version 1 style)', withState((state) => (state.userId = 'u1'))],
    ['uppercase session id', withState((state) => (state.session.id = state.session.id.toUpperCase()))],
    ['null actor', withState((state) => (state.actor = null))],
    ['actor without a user', withState((state) => (state.actor = {}))],
    ['uppercase actor', withState((state) => (state.actor = { userId: actorId.toUpperCase() }))],
    ['actor as text', withState((state) => (state.actor = actorId))],
    ['null password', withState((state) => (state.password = null))],
    ['elevation without expiry', withState((state) => (state.session.elevation = { assurance: 'primary', method: 'primary' }))],
    ['not an object', [capturedState]],
  ];
  for (const [label, value] of refused) {
    let error: unknown;
    try {
      parseAuthenticationState(value);
    } catch (caught) {
      error = caught;
    }
    assert.instanceOf(error, AppError, label);
    assert.deepEqual([(error as AppError).code, (error as AppError).status, (error as AppError).params], ['Bff.InvalidBackendResponse', 502, undefined], label);
  }
});

type Profile = { profileId: string; locale: string; showProviders: boolean };
const profileOf = (value: unknown) => (value && typeof value === 'object' && typeof (value as Profile).profileId === 'string' ? (value as Profile) : undefined);
const sameProfile = (identity: AuthenticationState<Profile>) => identity.product?.profileId === identity.userId;
const securityView = (identity: AuthenticationState<Profile>) => ({
  factors: identity.mfa.allowedFactors,
  providers: identity.product?.showProviders ? identity.reauthentication.providers : [],
  securityReset: identity.session.restriction?.kind === 'passwordChangeRequired' || identity.password?.changeRequired === true,
});

test('the product checks the whole snapshot, chooses the locale from it and projects a view for the browser', async () => {
  const product = { profileId: capturedState.userId, locale: 'de', showProviders: true };
  const locales: unknown[] = [];
  const { session, run } = setup(
    { 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(withState((state) => ((state.product = product), (state.password.changeRequired = true))))] },
    {
      stateProduct: profileOf as never,
      stateCheck: sameProfile as never,
      stateView: securityView as never,
      preferredLocale: ((value: Profile | null, identity: AuthenticationState<Profile>) => (locales.push(identity.userId), value?.locale)) as never,
    },
  );
  await run(async (context, event) => {
    signedInJar(context);
    const state = await session.readState(event, context);
    assert.strictEqual(state.status, 'authenticated');
    if (state.status !== 'authenticated') return;
    assert.deepEqual(state.view, { factors: ['totp', 'passkey'], providers: [], securityReset: true });
    assert.strictEqual(context.preferredLocale, 'de');
    assert.deepEqual(locales, [capturedState.userId]);
  });
});

test('a product profile of another subject, a refusing or throwing check and a throwing view never paint a signed-in state', async () => {
  const other = { profileId: actorId, locale: 'en', showProviders: false };
  const own = { profileId: capturedState.userId, locale: 'en', showProviders: false };
  const cases: [string, Record<string, unknown>, Partial<SessionOptions<Drafts>>][] = [
    ['mismatched product subject', withState((state) => (state.product = other)), { stateProduct: profileOf as never, stateCheck: sameProfile as never }],
    ['check answers a truthy non-boolean', withState((state) => (state.product = own)), { stateProduct: profileOf as never, stateCheck: (() => 'yes') as never }],
    ['check throws', withState((state) => (state.product = own)), { stateCheck: () => { throw new Error('profile store down'); } }],
    ['view throws', withState((state) => (state.product = own)), { stateView: () => { throw new Error('bad view'); } }],
  ];
  for (const [label, value, options] of cases) {
    const { session, run } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(value)] }, options);
    await run(async (context, event) => {
      signedInJar(context);
      const state = await session.readState(event, context);
      assert.deepEqual(state, { status: 'unavailable', error: { code: 'Bff.InvalidBackendResponse', status: 502 } }, label);
      assert.notInclude(JSON.stringify(state), 'profile store down', label);
      await session.currentAuth(event, context).then(
        () => assert.fail(`${label}: currentAuth answered a person`),
        (error: AppError) => assert.strictEqual(error.status, 503, label),
      );
    });
  }
});

test('without stateView the authenticated state carries no view member', async () => {
  const { session, run } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(capturedState)] });
  await run(async (context, event) => {
    signedInJar(context);
    const state = await session.readState(event, context);
    assert.deepEqual(Object.keys(state).sort(), ['identity', 'status']);
  });
});

test('a refused state clears what the last good one left: elevation window, saved language, proof freshness, held proof and enrollment', async () => {
  const until = new Date(Date.now() + 120_000).toISOString();
  const good = withState((state) => {
    state.product = { profileId: state.userId, locale: 'de', showProviders: false };
    state.session.elevation = { assurance: 'primary', method: 'primary', expiresAt: until };
  });
  const bad = withState((state) => (state.product = { profileId: actorId, locale: 'de', showProviders: false }));
  const { session, run } = setup(
    { 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(good), tasselliSuccessResponse(bad)] },
    { stateProduct: profileOf as never, stateCheck: sameProfile as never, preferredLocale: ((value: Profile | null) => value?.locale) as never },
  );
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    assert.strictEqual(context.elevatedUntil, Date.parse(until));
    assert.strictEqual(context.preferredLocale, 'de');
    context.freshProof = Date.now() + 60_000;
    context.stepUp = { token: 'held-proof', expiresAt: Date.now() + 60_000 };
    context.enrollment = { kind: 'totp', challengeId: 'c-1', expiresAt: Date.now() + 60_000 };
    assert.strictEqual((await session.readState(later(event), context)).status, 'unavailable');
    for (const name of ['elevatedUntil', 'preferredLocale', 'freshProof', 'stepUp', 'enrollment'] as const) assert.isUndefined(context[name], name);
  });
});

test('every context field belongs to one module namespace, and the identity fields to the modules that own them', () => {
  const owned = [...kitContextFields, ...sessionContextFields, ...csrfContextFields, ...elevationContextFields, ...ceremonyContextFields];
  // Compile-time: a new KitContext field fails here until a namespace lists it.
  const every: Record<Exclude<keyof KitContext, (typeof owned)[number]>, never> = {};
  assert.deepEqual(every, {});
  const once = owned.filter((field) => field !== 'enrollment');
  assert.strictEqual(new Set(once).size, once.length, 'no field in two namespaces');
  for (const field of identityContextFields) assert.include(owned, field);
});

const reducers = () => {
  const seen: Array<[string, IdentityEventInfo]> = [];
  const product = defineProductContext<Drafts>({
    initial: () => ({ mine: [], theme: null }),
    validate: (value) => (value && typeof value === 'object' && Array.isArray((value as Drafts).mine) ? (value as Drafts) : undefined),
    on: {
      // Person-scoped drafts survive only for the same person; the theme belongs to the browser.
      signIn: (state, info) => (seen.push(['signIn', info]), { mine: state.mine.filter((draft) => draft.userId === info.userId && info.userId === info.previousUserId), theme: state.theme }),
      sessionExpired: (state) => (seen.push(['sessionExpired', {}]), { mine: [], theme: state.theme }),
      noSession: (state) => state,
    },
  });
  return { product, seen };
};

test('sign-in as another person: the reducer learns the previous subject and drops that person\'s drafts and language', async () => {
  const first = '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f';
  const { product, seen } = reducers();
  const { session, run } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(capturedState)] }, { product });
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    assert.strictEqual(context.subject, first);
    context.product = { mine: [{ userId: first, text: 'draft of the first person' }], theme: 'dark' };
    context.preferredLocale = 'de';
    await session.establishSession(event, context, tasselliSessionGrant({ session: { userId: actorId } }));
    assert.deepEqual(seen.at(-1), ['signIn', { userId: actorId, previousUserId: first }]);
    assert.deepEqual(context.product, { mine: [], theme: 'dark' });
    assert.isUndefined(context.preferredLocale);
    assert.strictEqual(context.subject, actorId);
  });
});

test('sign-in of the same person again keeps that person\'s drafts and language', async () => {
  const first = '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f';
  const { product, seen } = reducers();
  const { session, run } = setup({}, { product });
  await run(async (context, event) => {
    signedInJar(context);
    context.subject = first;
    context.product = { mine: [{ userId: first, text: 'kept' }], theme: null };
    context.preferredLocale = 'de';
    await session.establishSession(event, context, tasselliSessionGrant({ session: { userId: first } }));
    assert.deepEqual(seen.at(-1), ['signIn', { userId: first, previousUserId: first }]);
    assert.deepEqual(context.product.mine, [{ userId: first, text: 'kept' }]);
    assert.strictEqual(context.preferredLocale, 'de');
  });
});

test('a state refused for the same subject withholds the product state from pages and gives it back once accepted', async () => {
  const first = capturedState.userId;
  const good = withState((state) => (state.product = { profileId: state.userId, locale: 'en', showProviders: false }));
  const bad = withState((state) => (state.product = { profileId: actorId, locale: 'en', showProviders: false }));
  const { product, seen } = reducers();
  const { session, run } = setup(
    { 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(good), tasselliSuccessResponse(bad), tasselliSuccessResponse(good)] },
    { product, stateProduct: profileOf as never, stateCheck: sameProfile as never },
  );
  const drafted = { mine: [{ userId: first, text: 'mine' }], theme: 'dark' };
  await run(async (context, event) => {
    signedInJar(context);
    assert.strictEqual((await session.readState(event, context)).status, 'authenticated');
    context.product = structuredClone(drafted);
    assert.strictEqual((await session.readState(later(event), context)).status, 'unavailable');
    assert.deepEqual(context.product, { mine: [], theme: null }, 'pages see the initial state');
    assert.deepEqual(context.heldProduct, drafted);
    assert.strictEqual(context.subject, first);
  });
  assert.deepEqual(seen, [], 'no reducer ran for the same subject');
  await run(async (context, event) => {
    assert.deepEqual(context.heldProduct, drafted, 'validated and kept across requests');
    assert.strictEqual((await session.readState(later(event), context)).status, 'authenticated');
    assert.deepEqual(context.product, drafted);
    assert.isUndefined(context.heldProduct);
  });
});

test('a state refused for another or an unknown subject ends the last person\'s product state as an expiry does', async () => {
  const first = capturedState.userId;
  const good = withState((state) => (state.product = { profileId: state.userId, locale: 'en', showProviders: false }));
  const other = withState((state) => {
    state.userId = actorId;
    state.product = { profileId: first, locale: 'en', showProviders: false };
  });
  for (const refused of [other, { version: 2, userId: 'NOT-A-GUID' }]) {
    const { product, seen } = reducers();
    const { session, run } = setup(
      { 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(good), tasselliSuccessResponse(refused), tasselliSuccessResponse(good)] },
      { product, stateProduct: profileOf as never, stateCheck: sameProfile as never },
    );
    await run(async (context, event) => {
      signedInJar(context);
      await session.readState(event, context);
      context.product = { mine: [{ userId: first, text: 'mine' }], theme: 'dark' };
      assert.strictEqual((await session.readState(later(event), context)).status, 'unavailable');
      assert.deepEqual(seen.map(([name]) => name), ['sessionExpired']);
      assert.isUndefined(context.subject);
      assert.deepEqual(context.product, { mine: [], theme: null }, 'still withheld');
      assert.deepEqual(context.heldProduct, { mine: [], theme: 'dark' }, 'only what the expiry hook keeps');
      assert.strictEqual((await session.readState(later(event), context)).status, 'authenticated');
      assert.deepEqual(context.product, { mine: [], theme: 'dark' });
    });
  }
});

test('an accepted state naming another subject than the last one ends the last person\'s product state', async () => {
  const first = capturedState.userId;
  const other = withState((state) => (state.userId = actorId));
  const { product, seen } = reducers();
  const { session, run } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'GET /auth/identity/state': [tasselliSuccessResponse(capturedState), tasselliSuccessResponse(other)] }, { product });
  await run(async (context, event) => {
    signedInJar(context);
    await session.readState(event, context);
    context.product = { mine: [{ userId: first, text: 'mine' }], theme: 'dark' };
    await session.readState(later(event), context);
    assert.deepEqual(seen.map(([name]) => name), ['sessionExpired']);
    assert.deepEqual(context.product, { mine: [], theme: 'dark' });
    assert.strictEqual(context.subject, actorId);
  });
});

test('an interrupted refresh answer keeps its request id: the next request resends the same one', async () => {
  const { session, run, requests, calls } = setup({
    'POST /auth/session/browser/refresh': [
      () => {
        throw new TypeError('connection reset');
      },
      tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2' }) }),
    ],
    'GET /orders': [tasselliSessionResponse({ n: 1 })],
  });
  await run(async (context) => signedInJar(context, Date.now() - 1));
  const lost = await rejected(run((context, event) => session.authenticatedUpstream(event, context, '/orders')));
  assert.strictEqual(lost.code, 'Bff.BackendUnavailable');
  await run(async (context) => assert.ok(context.refreshRetry, 'kept, sealed with the context'));
  assert.deepEqual((await run((context, event) => session.authenticatedUpstream(event, context, '/orders'))).data, { n: 1 });
  await run(async (context) => assert.isUndefined(context.refreshRetry));
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh', 'POST /auth/session/browser/refresh', 'GET /orders']);
  const [first, second] = await Promise.all(requests.slice(0, 2).map((request) => request.text()));
  assert.strictEqual(second, first);
});

const renewalAnswer = () => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2', refresh: 'r2', client: 'binding-1' }) });

test('waitUntil keeps a refresh until its credentials are stored and the lock is free, and nothing else of the call', async () => {
  const kept: Promise<unknown>[] = [];
  const memory = memoryContextStore();
  const order: string[] = [];
  const store: ContextStore = {
    ...memory,
    write: async (...args) => {
      await pause(5);
      const version = await memory.write(...args);
      order.push('stored');
      return version;
    },
  };
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const { session, layer, run, browserId } = setup(
    {
      'POST /auth/session/browser/refresh': [async () => (order.push('sent'), renewalAnswer())],
      'GET /orders': [async () => (await answered, tasselliSessionResponse({ n: 1 }))],
    },
    { store, waitUntil: (promise) => void kept.push(promise.then((value) => (order.push('kept'), value))) },
  );
  await run(async (context) => signedInJar(context, Date.now() - 1));
  order.length = 0;
  const call = run((context, event) => session.authenticatedUpstream(event, context, '/orders'));
  while (!kept.length) await pause(1);
  assert.isUndefined(await kept[0]);
  assert.deepEqual(order, ['stored', 'sent', 'stored', 'kept'], 'the request id before the send, the credentials once after it');
  // The call that refreshed still waits for its own answer, and holds nothing.
  const next = requestEvent({ method: 'POST', cookies: { '__Host-app-context': browserId()! } });
  await layer.withContext(next, async (context) => assert.deepEqual([context.cookies[`${prefix}refresh`]?.value, context.refreshRetry], ['r2', undefined]));
  answer();
  assert.deepEqual((await call).data, { n: 1 });
  assert.lengthOf(kept, 1);
});

test('with waitUntil, a call that holds the lock for its whole action stores the renewed credentials at once', async () => {
  for (const kept of [[] as Promise<unknown>[], undefined]) {
    const memory = memoryContextStore();
    let writes = 0;
    const store: ContextStore = { ...memory, write: (...args) => (writes++, memory.write(...args)) };
    const { session, layer, run, browserId } = setup({ 'POST /auth/session/browser/refresh': [renewalAnswer()] }, { store, ...(kept ? { waitUntil: (promise) => void kept.push(promise) } : {}) });
    await run(async (context) => signedInJar(context, Date.now() - 1));
    writes = 0;
    const event = requestEvent({ method: 'POST', cookies: { '__Host-app-context': browserId()! } });
    await layer.withContext(event, async (context) => {
      await session.refresh(event, context);
      await kept?.[0];
      assert.strictEqual(writes, kept ? 2 : 1, 'the request id, and with waitUntil the credentials');
    });
    assert.strictEqual(writes, 2, 'the end of the call has nothing more to store');
  }
});

test('what waitUntil gets never rejects, whatever ends the refresh, and the call alone answers for it', async () => {
  const memory = memoryContextStore();
  let sent = false;
  const failing: ContextStore = {
    ...memory,
    write: async (...args) => {
      if (sent) throw new Error('store down');
      return memory.write(...args);
    },
  };
  const failures: [Handler, string, ContextStore?][] = [
    [() => { throw new TypeError('connection reset'); }, 'Bff.BackendUnavailable'],
    [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }), 'Bff.SessionExpired'],
    [tasselliSessionErrorResponse('Backend.Down', { status: 503 }), 'Backend.Down'],
    [() => ((sent = true), renewalAnswer()), 'Bff.ContextUnavailable', failing],
  ];
  for (const [answer, code, store] of failures) {
    const kept: Promise<unknown>[] = [];
    const { session, run } = setup({ 'POST /auth/session/browser/refresh': [answer] }, { ...(store ? { store } : {}), waitUntil: (promise) => void kept.push(promise) });
    await run(async (context) => signedInJar(context, Date.now() - 1));
    const error = await rejected(run((context, event) => session.authenticatedUpstream(event, context, '/orders')));
    assert.strictEqual(error.code, code);
    // A refusal hands over the end of the session as well.
    assert.deepEqual(await Promise.all(kept), code === 'Bff.SessionExpired' ? [undefined, undefined] : [undefined], code);
  }
});

test('a waitUntil that throws changes nothing, and a call that sends no refresh hands it nothing', async () => {
  let asked = 0;
  const { session, run } = setup(
    { 'POST /auth/session/browser/refresh': [renewalAnswer()], 'GET /orders': [tasselliSessionResponse({ n: 1 }), tasselliSessionResponse({ n: 2 })] },
    {
      waitUntil: () => {
        asked++;
        throw new Error('no request');
      },
    },
  );
  await run(async (context) => signedInJar(context, Date.now() - 1));
  assert.deepEqual((await run((context, event) => session.authenticatedUpstream(event, context, '/orders'))).data, { n: 1 });
  assert.strictEqual(asked, 1);
  assert.deepEqual((await run((context, event) => session.authenticatedUpstream(event, context, '/orders'))).data, { n: 2 });
  assert.strictEqual(asked, 1);
});

test('with waitUntil, calls of one context that lapse one after the other share the refresh and its outcome', async () => {
  const lapsed = () => tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 });
  const outcomes: [() => Response, unknown[], number][] = [
    [renewalAnswer, [{ n: 1 }, { n: 1 }], 0],
    [lapsed, ['Bff.SessionExpired', 'Bff.SessionExpired'], 1],
    [() => tasselliSessionErrorResponse('Backend.Down', { status: 503 }), ['Backend.Down', 'Backend.Down'], 0],
  ];
  for (const method of ['GET', 'POST']) {
    // The second call lapses while the first one's refresh is under way, then while its credentials are being stored.
    for (const second of ['sent', 'storing'] as const) {
      for (const [answer, expected, ends] of outcomes) {
        // A failure leaves nothing to store, and a refusal no credential to refresh with, as without waitUntil.
        if (second === 'storing' && answer !== renewalAnswer) continue;
        const phase = { sent: held(), storing: held() };
        let answered = false;
        const memory = memoryContextStore();
        const store: ContextStore = {
          ...memory,
          write: async (...args) => {
            if (answered) phase.storing.release();
            await pause(20);
            return memory.write(...args);
          },
        };
        const refreshed = async () => {
          phase.sent.release();
          await pause(20);
          answered = true;
          return answer();
        };
        const orders: Handler[] = [lapsed(), async () => (await phase[second].released, lapsed()), ...[1, 2].map(() => tasselliSessionResponse({ n: 1 }))];
        const { session, layer, run, calls, unauthorized, browserId } = setup({ 'POST /auth/session/browser/refresh': [refreshed, refreshed], 'GET /orders': orders }, { store, waitUntil: () => undefined });
        await run(async (context) => signedInJar(context));
        const event = requestEvent({ method, cookies: { '__Host-app-context': browserId()! } });
        const call = (context: Ctx) => session.call(event, context, '/orders').then(({ data }) => data, (error: AppError) => error.code);
        const answers = await layer.withContext(event, (context) => Promise.all([call(context), call(context)]));
        const label = `${method} ${second} ${String(expected[0])}`;
        assert.deepEqual(answers, expected, label);
        assert.lengthOf(calls().filter((sent) => sent.endsWith('/refresh')), 1, label);
        assert.lengthOf(unauthorized, ends, label);
      }
    }
  }
});

test('with waitUntil, a refused refresh is kept until the end of the session is stored, with what the hooks left', async () => {
  for (const method of ['GET', 'POST']) {
    for (const read of ['call', 'readState'] as const) {
      const kept: Promise<unknown>[] = [];
      const memory = memoryContextStore();
      const store: ContextStore = { ...memory, write: async (...args) => (await pause(5), memory.write(...args)) };
      const { session, layer, run, browserId } = setup(
        {
          'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 })],
          'GET /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 })],
          'GET /auth/identity/state': [tasselliErrorResponse('Authentication.InvalidSession', { status: 401 })],
        },
        {
          store,
          waitUntil: (promise) => void kept.push(promise),
          onUnauthorized: async (_event, context) => {
            await pause(5);
            context.product.theme = 'ended';
          },
        },
      );
      await run(async (context) => {
        signedInJar(context);
        context.elevatedUntil = Date.now() + 60_000;
      });
      const event = requestEvent({ method, cookies: { '__Host-app-context': browserId()! } });
      // The request ends with what it was kept for: nothing after it counts.
      void layer.withContext(event, async (context) => {
        await (read === 'call' ? session.call(event, context, '/orders') : session.readState(event, context)).catch(() => undefined);
        await new Promise(() => undefined);
      });
      while (!kept.length) await pause(1);
      for (let done = 0; done < kept.length; done++) assert.isUndefined(await kept[done]);
      const next = requestEvent({ cookies: { '__Host-app-context': browserId()! } });
      await layer.withContext(next, async (context) => {
        assert.deepEqual([context.product.theme, context.elevatedUntil, context.cookies[`${prefix}refresh`]], ['ended', undefined, undefined], `${method} ${read}`);
      });
    }
  }
});

test('two processes refreshing one browser send one request id; the later store write loses with 409', async () => {
  const store = memoryContextStore();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let arrived!: () => void;
  const inFlight = new Promise<void>((resolve) => (arrived = resolve));
  const grant = () => tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2' }) });
  const tabA = setup(
    {
      'POST /auth/session/browser/refresh': [
        async () => {
          arrived();
          await gate;
          return grant();
        },
      ],
      'GET /orders': [tasselliSessionResponse({ tab: 'a' })],
    },
    { store },
  );
  const tabB = setup({ 'POST /auth/session/browser/refresh': [grant()], 'GET /orders': [tasselliSessionResponse({ tab: 'b' })] }, { store });
  await tabA.run(async (context) => signedInJar(context, Date.now() - 1));
  const browser = tabA.browserId()!;
  const open = (tab: typeof tabA) => (action: (context: Ctx, event: TestRequestEvent) => Promise<unknown>) => {
    const event = requestEvent({ url: 'https://app.example/api/x', cookies: { '__Host-app-context': browser } });
    return tab.layer.withContext(event, (context) => action(context, event));
  };
  const a = open(tabA)((context, event) => tabA.session.authenticatedUpstream(event, context, '/orders'));
  await inFlight;
  // Another process (another isolate) takes the next request of the same browser while the first refresh is out.
  const b = await open(tabB)((context, event) => tabB.session.authenticatedUpstream(event, context, '/orders'));
  assert.deepEqual((b as { data: unknown }).data, { tab: 'b' });
  release();
  const lost = await rejected(a);
  assert.deepEqual([lost.code, lost.status], ['Bff.ContextConflict', 409]);
  const [first, second] = await Promise.all([tabA.requests[0]!.text(), tabB.requests[0]!.text()]);
  assert.strictEqual(second, first, 'the same refresh id, which Tasselli answers with the same grant');
});

test('a call carrying step-up headers is never repeated after a lapse: the session renews and the caller verifies again', async () => {
  const { session, run, calls, requests } = setup({
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession')],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies() })],
  });
  await run(async (context, event) => {
    signedInJar(context);
    const error = await rejected(session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {}, headers: { 'X-Tasselli-Step-Up': 'proof-1' } }));
    assert.deepEqual([error.code, error.status], ['Bff.StepUpRequired', 409]);
  });
  assert.deepEqual(calls(), ['POST /orders', 'POST /auth/session/browser/refresh']);
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
});

test('a binding change is reported once its answer was accepted; a refresh or a rejected answer reports nothing', async () => {
  const changes: Array<{ path: string; bound: boolean; csrf: string | undefined; stepUp: unknown }> = [];
  const { session, run } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer('csrf-1', [client('binding-2')]), contextAnswer('csrf-2', [`${prefix}client=b3; Path=/; HttpOnly`])],
      'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: [...tasselliGrantCookies(), client('binding-2')] })],
    },
    { onBindingChange: (_event, context, change) => changes.push({ ...change, csrf: context.backendCsrf, stepUp: context.stepUp }) },
  );
  await run(async (context, event) => {
    signedInJar(context);
    context.stepUp = { token: 'held', expiresAt: Date.now() + 60_000, binding: null };
    delete context.backendCsrf;
    await session.ensureBinding(event, context);
    assert.deepEqual(changes, [{ path: '/auth/session/browser/context', bound: true, csrf: undefined, stepUp: undefined }]);
    await session.refresh(event, context);
    assert.strictEqual(changes.length, 1, 'a refresh keeps the binding');
    delete context.backendCsrf;
    // A client cookie without Secure is a contract violation: refused, nothing applied, nothing reported.
    assert.strictEqual((await rejected(session.ensureBinding(event, context))).code, 'Bff.InvalidBackendResponse');
    assert.strictEqual(changes.length, 1);
    assert.strictEqual(context.cookies[`${prefix}client`]!.value, 'binding-2');
  });
});

test('the accepted cookie set is configurable; a kept cookie still meets the contract, and expiry and deletion apply', async () => {
  assert.throws(() => sealedContext({ cookies: [/tasselli/] }), TypeError);
  assert.throws(() => sealedContext({ cookies: [/^a$/g] }), TypeError);
  assert.throws(() => sealedContext({ cookies: ['bad name'] }), TypeError);
  const lines = [
    tasselliCookie('__Host-tasselli.oidc.intent1', 'i'),
    tasselliCookie('__Host-app-device', 'd', { maxAge: 60 }),
    tasselliCookie('__Host-app-gone', 'g', { maxAge: 0 }),
    tasselliCookie('__Host-app-past', 'p', { expires: new Date(Date.now() - 1_000) }),
  ];
  const { session, run, requests } = setup(
    {
      'POST /orders': [
        tasselliSessionResponse({}, { cookies: lines }),
        tasselliSessionResponse({}, { cookies: [tasselliCookie('__Host-app-device', 'd2', { domain: 'api.example' })] }),
        tasselliSessionErrorResponse('Orders.Gone', { status: 410, cookies: [tasselliCookieDeletion('__Host-app-device')] }),
      ],
      'GET /orders': [tasselliSessionResponse({}), tasselliSessionResponse({})],
    },
    { session: sealedContext({ cookies: ['__Host-app-device', /^__Host-app-(?:gone|past)$/] }) },
  );
  await run(async (context, event) => {
    signedInJar(context);
    await session.upstream(event, context, '/orders', { method: 'POST', body: {} });
    assert.sameMembers(Object.keys(context.cookies), [`${prefix}access`, `${prefix}refresh`, `${prefix}client`, '__Host-app-device'], 'the bridge default is replaced; Max-Age=0 and a past Expires delete');
    assert.approximately(context.cookies['__Host-app-device']!.expiresAt!, Date.now() + 60_000, 2_000);
    // A recognized name with an invalid attribute is refused, and the jar stays as it was.
    assert.strictEqual((await rejected(session.upstream(event, context, '/orders', { method: 'POST', body: {} }))).code, 'Bff.InvalidBackendResponse');
    assert.strictEqual(context.cookies['__Host-app-device']!.value, 'd');
    await session.upstream(event, context, '/orders');
    context.cookies['__Host-app-device']!.expiresAt = Date.now() - 1;
    await session.upstream(event, context, '/orders');
    await rejected(session.upstream(event, context, '/orders', { method: 'POST', body: {} }));
    assert.notProperty(context.cookies, '__Host-app-device');
  });
  assert.include(requests[2]!.headers.get('cookie')!, '__Host-app-device=d');
  assert.notInclude(requests[3]!.headers.get('cookie')!, '__Host-app-device', 'an expired cookie is not sent');
});

test('an accepted cookie pattern counts only when it matches the whole name', async () => {
  const { session, run } = setup(
    { 'GET /orders': [tasselliSessionResponse({}, { cookies: [tasselliCookie('__Host-app-device-and-more', 'x'), tasselliCookie('__Host-app-device', 'd')] })] },
    { session: sealedContext({ cookies: [/^__Host-app-device|unused$/] }) },
  );
  await run(async (context, event) => {
    await session.upstream(event, context, '/orders');
    assert.deepEqual(Object.keys(context.cookies), ['__Host-app-device']);
  });
});

test('a throwing onBindingChange is reported and the call goes on', async () => {
  const logged: string[] = [];
  const original = console.error;
  console.error = (line: string) => void logged.push(line);
  try {
    const { session, run } = setup(
      { 'GET /auth/session/browser/context': [contextAnswer('csrf-2', [client('binding-2')])] },
      {
        onBindingChange: () => {
          throw new AppError('Product.Broken', 500);
        },
      },
    );
    await run(async (context, event) => {
      signedInJar(context);
      delete context.backendCsrf;
      await session.ensureBinding(event, context);
      assert.strictEqual(context.backendCsrf, 'csrf-2');
      assert.strictEqual(context.cookies[`${prefix}client`]!.value, 'binding-2');
    });
  } finally {
    console.error = original;
  }
  assert.strictEqual(logged.length, 1);
  assert.match(logged[0]!, /onBindingChange failed: Product\.Broken$/);
});

test('prototype names are never kept, even under a pattern that matches every name', async () => {
  assert.throws(() => sealedContext({ cookies: ['__proto__'] }), TypeError);
  const { session, run } = setup(
    { 'GET /orders': [tasselliSessionResponse({}, { cookies: [tasselliCookie('__proto__', 'x'), tasselliCookie('constructor', 'y'), tasselliCookie('prototype', 'z'), tasselliCookie('kept', 'k')] })] },
    { session: sealedContext({ cookies: [/^.*$/] }) },
  );
  await run(async (context, event) => {
    await session.upstream(event, context, '/orders');
    assert.deepEqual(Object.keys(context.cookies), ['kept']);
    assert.strictEqual(Object.getPrototypeOf(context.cookies), Object.prototype);
  });
});

// Parallel calls of one browser: the reads overlap, binding and refresh stay single-flight, cookies merge, and one
// request reads the authentication state once.

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function parallelSetup(routes: Record<string, Handler[]>) {
  const tab = setup(routes);
  const loads = (count: number) => {
    const event = requestEvent({ url: 'https://app.example/dashboard', cookies: { '__Host-app-context': tab.browserId()! } });
    return { event, loads: Array.from({ length: count }, () => ({ ...event }) as TestRequestEvent) };
  };
  return { ...tab, loads };
}

test('parallel reads of one browser overlap instead of queueing', async () => {
  let inFlight = 0;
  let peak = 0;
  const slow = async () => {
    peak = Math.max(peak, ++inFlight);
    await pause(150);
    inFlight--;
    return tasselliSessionResponse({ ok: true });
  };
  const { session, layer, run, loads } = parallelSetup({ 'GET /orders': Array.from({ length: 7 }, () => slow) });
  await run(async (context) => signedInJar(context));
  const { event, loads: seven } = loads(7);
  const started = performance.now();
  const results = await Promise.all(seven.map((load) => layer.withContext(load, (context) => session.call(load, context, '/orders'))));
  const elapsed = performance.now() - started;
  assert.strictEqual(peak, 7, 'every read was in flight at once');
  assert.isBelow(elapsed, 600, 'one round trip, not seven');
  assert.deepEqual(results.map((result) => result.data), Array.from({ length: 7 }, () => ({ ok: true })));
  assert.deepEqual(event.cookieWrites, [], 'a read changes nothing and stores nothing');
});

test('parallel calls that find an expired access cookie refresh once; the others use its credentials', async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const { session, layer, run, loads, requests } = parallelSetup({
    'POST /auth/session/browser/refresh': [
      async () => {
        await held;
        return tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies({ access: 'a2', refresh: 'r2', client: 'binding-1' }) });
      },
    ],
    'GET /orders': Array.from({ length: 5 }, (_, index) => tasselliSessionResponse({ n: index })),
  });
  await run(async (context) => signedInJar(context, Date.now() - 1));
  const calls = loads(5).loads.map((load) => layer.withContext(load, (context) => session.authenticatedUpstream(load, context, '/orders')));
  await pause(10);
  release();
  await Promise.all(calls);
  const sent = requests.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  assert.deepEqual(sent, ['POST /auth/session/browser/refresh', ...Array.from({ length: 5 }, () => 'GET /orders')], 'exactly one refresh');
  for (const request of requests.slice(1)) assert.include(request.headers.get('cookie')!, `${prefix}access=a2`, 'every read carries the renewed access cookie');
  await run(async (context) => {
    assert.strictEqual(context.cookies[`${prefix}refresh`]?.value, 'r2');
    assert.strictEqual(context.backendCsrf, 'csrf-2');
    assert.isUndefined(context.refreshRetry);
  });
});

test('parallel calls of a browser without a binding bind once', async () => {
  const { session, layer, run, loads, calls } = parallelSetup({
    'GET /auth/session/browser/context': [async () => (await pause(20), contextAnswer('csrf-9'))],
    'GET /orders': Array.from({ length: 3 }, () => tasselliSessionResponse({})),
  });
  await run(async (context) => void (context.product.theme = 'stored'));
  await Promise.all(loads(3).loads.map((load) => layer.withContext(load, (context) => session.call(load, context, '/orders'))));
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'GET /orders', 'GET /orders', 'GET /orders']);
  await run(async (context) => assert.strictEqual(context.backendCsrf, 'csrf-9'));
});

test('cookies set by the answers of parallel reads are all kept', async () => {
  const answer = (name: string, value: string) => async () => (await pause(10), tasselliSessionResponse({}, { cookies: [tasselliCookie(`${prefix}${name}`, value)] }));
  const { session, layer, run, loads } = parallelSetup({ 'GET /orders': [answer('context', 'c1'), answer('continuation', 'k1')] });
  await run(async (context) => signedInJar(context));
  await Promise.all(loads(2).loads.map((load) => layer.withContext(load, (context) => session.call(load, context, '/orders'))));
  await run(async (context) => {
    assert.strictEqual(context.cookies[`${prefix}context`]?.value, 'c1');
    assert.strictEqual(context.cookies[`${prefix}continuation`]?.value, 'k1');
    assert.strictEqual(context.cookies[`${prefix}access`]?.value, 'a1');
  });
});

test('one request reads the authentication state once: the hook, its parallel loads and a later read share the answer until it writes', async () => {
  const { session, layer, run, loads, calls } = parallelSetup({
    'GET /auth/identity/state': [async () => (await pause(20), stateAnswer()), stateAnswer(), stateAnswer()],
    'POST /orders': [tasselliSessionResponse({})],
  });
  await run(async (context) => signedInJar(context));
  const { event, loads: three } = loads(3);
  const read = (load: TestRequestEvent) => layer.withContext(load, (context) => session.readState(load, context));
  const hook = await read({ ...event } as TestRequestEvent);
  const views = await Promise.all(three.map(read));
  assert.deepEqual([hook, ...views].map((state) => state.status), ['authenticated', 'authenticated', 'authenticated', 'authenticated']);
  assert.notStrictEqual((views[0] as { identity: unknown }).identity, (views[1] as { identity: unknown }).identity, 'each caller gets its own copy');
  assert.deepEqual(calls(), ['GET /auth/identity/state']);
  // A write of the request: every later read asks the backend again.
  await layer.withContext({ ...event } as TestRequestEvent, async (context) => {
    await session.upstream(event, context, '/orders', { method: 'POST', body: {} });
    await session.readState(event, context);
  });
  // Another request reads for itself.
  await run((context, other) => session.readState(other, context));
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /orders', 'GET /auth/identity/state', 'GET /auth/identity/state']);
});

test('a request that stays open sees a sign-out of another request within seconds, and asks nothing before', async () => {
  const inner = memoryContextStore();
  let storeReads = 0;
  const store: ContextStore = { ...inner, read: (name) => (storeReads++, inner.read(name)) };
  let revoked = false;
  const state = () => (revoked ? tasselliSessionErrorResponse('Authentication.InvalidSession') : stateAnswer());
  const harness = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [state, state, state, state, state, state],
    'POST /auth/session/browser/logout': [() => ((revoked = true), tasselliSessionResponse(null, { cookies: [tasselliCookieDeletion(`${prefix}access`), tasselliCookieDeletion(`${prefix}refresh`)] }))],
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidSession'), tasselliSessionErrorResponse('Authentication.InvalidSession')],
  }, { store });
  const { session, layer, run, calls } = harness;
  await run(async (context) => signedInJar(context));
  await run((context, event) => session.currentAuth(event, context));
  const id = harness.browserId()!;
  const stream = requestEvent({ url: 'https://app.example/api/stream', cookies: { '__Host-app-context': id } });
  const check = () => layer.withContext(stream, (context) => session.currentAuth(stream, context));
  const held = requestEvent({ url: 'https://app.example/api/other', cookies: { '__Host-app-context': id } });
  const now = Date.now;
  let passed = 0;
  Date.now = () => now() + passed;
  try {
    await layer.withContext(held, async (context) => {
      await session.currentAuth(held, context);
      storeReads = 0;
      const before = calls().length;
      for (let index = 0; index < 20; index++) {
        assert.strictEqual((await check()).userId, tasselliTestUserId);
        passed += 200;
      }
      assert.deepEqual([storeReads, calls().length - before], [1, 1], 'many checks, one read of each');
      await run((other, event) => session.signOut(event, other));
      passed += 1_000;
      assert.strictEqual((await rejected(check())).status, 401, 'each check opens the context');
      passed += 5_000;
      assert.include([401, 503], (await rejected(session.currentAuth(held, context))).status, 'the context stays open');
    });
  } finally {
    Date.now = now;
  }
  assert.deepEqual(stream.cookieWrites.filter((write) => write.value), []);
});

for (const [login, persistent] of [['a remembered login', true], ['a login for the browser session', false]] as const) {
  test(`a request that stays open renews a lapsed session after its answer went out, when no cookie can be set any more: ${login}`, async () => {
    // The host gives the three cookies of a login an expiry, or none of them, and a refresh keeps that choice.
    const cookies = (index: number) => [['access', 300], ['refresh', 86_400], ['client', 86_400]].map(([name, seconds]) =>
      tasselliCookie(`${prefix}${name}`, name === 'client' ? 'binding-1' : `${String(name)[0]}${index}`, persistent ? { expires: new Date(Date.now() + Number(seconds) * 1000) } : {}));
    let passed = 0;
    const state = (request: Request) => (request.headers.get('cookie')?.includes(`${prefix}access=a${passed ? 2 : 1}`) ? stateAnswer() : tasselliSessionErrorResponse('Authentication.InvalidSession'));
    const harness = setup({
      'GET /auth/identity/state': [state, state, state, state, state],
      'POST /auth/session/browser/refresh': [() => tasselliSessionResponse(tasselliSessionGrant(), { cookies: cookies(2) })],
    });
    const { session, layer, run, calls } = harness;
    await run(async (context, event) => {
      signedInJar(context);
      context.cookies = {};
      session.strategy.acceptResponse(event, context, new Headers(cookies(1).map((line) => ['set-cookie', line] as [string, string])), session.strategy.paths.login);
    });
    await run((context, event) => session.currentAuth(event, context));
    const stream = requestEvent({ url: 'https://app.example/api/stream', cookies: { '__Host-app-context': harness.browserId()! } });
    const check = () => layer.withContext(stream, (context) => session.currentAuth(stream, context));
    const now = Date.now;
    Date.now = () => now() + passed;
    try {
      assert.strictEqual((await check()).userId, tasselliTestUserId);
      // As SvelteKit does once the answer is made.
      stream.cookies.set = () => {
        throw new Error('cookies after the response');
      };
      passed = 301_000;
      assert.strictEqual((await check()).userId, tasselliTestUserId, 'the stream goes on');
      const kept = await run(async (context) => ['access', 'refresh'].map((name) => context.cookies[prefix + name]?.value));
      assert.deepEqual(kept, ['a2', 'r2'], 'the renewed session is stored for the other requests');
    } finally {
      Date.now = now;
    }
    assert.lengthOf(calls().filter((call) => call.endsWith('/refresh')), 1);
  });
}

test('the refresh cookie goes to the refresh and logout routes alone, also under paths of the product', async () => {
  const jar = () => Object.fromEntries(['access', 'refresh', 'client'].map((name) => [prefix + name, { value: name[0]!, path: '/' }]));
  const sent = (strategy: ReturnType<typeof sealedContext>, path: string) =>
    new Headers(strategy.requestHeaders(requestEvent(), { cookies: jar(), product: null } as unknown as KitContext<unknown>, path)).get('cookie');
  const [without, whole] = [`${prefix}access=a; ${prefix}client=c`, `${prefix}access=a; ${prefix}refresh=r; ${prefix}client=c`];
  const usual = sealedContext();
  for (const [name, path] of Object.entries(usual.paths)) if (path) assert.strictEqual(sent(usual, path), ['refresh', 'logout'].includes(name) ? whole : without, name);
  for (const path of ['/orders', '/auth/session/browser/refresh/x', '/auth/identity/login/browser/password', '/auth/session/refresh']) assert.strictEqual(sent(usual, path), without, path);
  const moved = sealedContext({ paths: { refresh: '/gate/renew', logout: '/gate/leave' } });
  assert.deepEqual(['/gate/renew', '/gate/leave', '/auth/session/browser/refresh'].map((path) => sent(moved, path)), [whole, whole, without]);

  const { session, run, requests } = setup({
    'POST /orders': [tasselliSessionErrorResponse('Authentication.InvalidSession'), tasselliSessionResponse({ ok: true })],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2', refresh: 'r2', client: 'binding-1' }) })],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null, {})],
  });
  await run(async (context, event) => {
    signedInJar(context);
    await session.authenticatedUpstream(event, context, '/orders', { method: 'POST', body: {} });
    await session.signOut(event, context);
  });
  const carried = requests.map((request) => [new URL(request.url).pathname, /refresh=([^;]*)/.exec(request.headers.get('cookie') ?? '')?.[1]]);
  assert.deepEqual(carried, [['/orders', undefined], ['/auth/session/browser/refresh', 'r1'], ['/orders', undefined], ['/auth/session/browser/logout', 'r2']]);
});

test('a sign-in over a session logs the replaced one out at the host, once the new one is stored, and never fails for it', async () => {
  const next = '0198c0de-0000-7000-8000-00000000beef';
  const inner = memoryContextStore();
  let log: string[] = [];
  let broken = false;
  const store: ContextStore = {
    ...inner,
    rotate: async (...args) => {
      if (broken) throw new Error('disk');
      log.push('stored');
      return inner.rotate(...args);
    },
  };
  const taken = () => tasselliSessionResponse(null, { cookies: ['access', 'refresh', 'client'].map((name) => tasselliCookieDeletion(prefix + name)) });
  const grant = (session: Record<string, unknown> = {}) => tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2', session: { userId: next, ...session } }), { cookies: tasselliGrantCookies({ access: 'a2', refresh: 'r2', client: 'binding-2' }) });
  const signIn = async (options: { login?: Response; logout?: Handler; over?: boolean; product?: typeof drafts } = {}) => {
    log = [];
    const harness = setup({
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/session/browser/login': [options.login ?? grant()],
      'POST /auth/session/browser/logout': [(request) => (log.push('logout'), typeof options.logout === 'function' ? options.logout(request) : (options.logout ?? taken()))],
    }, { store, ...(options.product ? { product: options.product } : {}) });
    if (options.over !== false) await harness.run(async (context) => signedInJar(context));
    let failure: unknown;
    const outcome = await harness.run((context, event) => harness.session.establishSession(event, context, { userId: next, proof: 'login-proof' })).catch((error: unknown) => void (failure = error));
    const jar = await harness.run(async (context) => ['access', 'refresh', 'client'].map((name) => context.cookies[prefix + name]?.value));
    return { outcome, failure, jar, log, last: harness.requests.at(-1)! };
  };
  const original = console.error;
  const logged: string[] = [];
  console.error = (line: string) => void logged.push(line);
  try {
    const signedIn = await signIn();
    assert.strictEqual(signedIn.outcome?.status, 'signedIn');
    assert.deepEqual(signedIn.log, ['stored', 'logout']);
    assert.deepEqual([signedIn.last.headers.get('cookie'), signedIn.last.headers.get('x-session-csrf')], [`${prefix}access=a1; ${prefix}refresh=r1; ${prefix}client=binding-1`, 'csrf-1'], 'under the binding and the token of the old session');
    assert.deepEqual(signedIn.jar, ['a2', 'r2', 'binding-2'], 'the cookies the host deletes are those of the old session');

    // Whatever the logout answers, the person is signed in.
    const refusals: [Handler, number][] = [[tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }), 0], [new Response('down', { status: 500 }), 1], [() => { throw new Error('no answer'); }, 1]];
    for (const [logout, reported] of refusals) {
      logged.length = 0;
      const answer = await signIn({ logout });
      assert.deepEqual([answer.outcome?.status, answer.log, answer.jar], ['signedIn', ['stored', 'logout'], ['a2', 'r2', 'binding-2']]);
      assert.lengthOf(logged, reported);
      if (reported) assert.match(logged[0]!, /Logout of the replaced session failed: /);
    }

    // The new session is not stored: the old one is all the browser has, and it stays.
    broken = true;
    const unstored = await signIn();
    broken = false;
    assert.strictEqual((unstored.failure as AppError).code, 'Bff.ContextUnavailable');
    assert.deepEqual([unstored.log, unstored.jar], [[], ['a1', 'r1', 'binding-1']]);

    // A hook that throws leaves the new session stored, so the old one ends.
    const hook = await signIn({ product: defineProductContext<Drafts>({ ...drafts, on: { signIn: () => { throw new Error('product bug'); } } }) });
    assert.match(String(hook.failure), /product bug/);
    assert.deepEqual(hook.log, ['stored', 'logout']);

    assert.deepEqual((await signIn({ over: false })).log.filter((line) => line === 'logout'), [], 'nothing to end at a first sign-in');
    assert.deepEqual((await signIn({ login: grant({ actor: { userId: tasselliTestUserId } }) })).log, ['stored'], 'the host ends the session an impersonation starts from');
  } finally {
    console.error = original;
  }
});

test('the answer of a sign-in keeps its own trace id when the logout of the replaced session is refused', async () => {
  const refusal = new Response(JSON.stringify({ code: 'Host.Down' }), { status: 500, headers: { 'content-type': 'application/json', 'x-tasselli-traceid': '0af7651916cd43dd8448eb211c80319c' } });
  const { session, run } = setup({
    'POST /auth/session/browser/login': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies({ client: 'binding-2' }) })],
    'POST /auth/session/browser/logout': [refusal],
  });
  await run(async (context) => signedInJar(context));
  const trace = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' };
  const original = console.error;
  console.error = () => undefined;
  try {
    await run((context, event) => {
      (event.locals as { trace?: unknown }).trace = trace;
      return session.establishSession(event, context, { userId: tasselliTestUserId, proof: 'login-proof' });
    });
  } finally {
    console.error = original;
  }
  assert.deepEqual(trace, { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' });
});

test('the logout of a replaced session holds a sign-in back for 5 seconds at most', async () => {
  let asked!: () => void;
  const sent = new Promise<void>((resolve) => (asked = resolve));
  const { session, run } = setup({
    'POST /auth/session/browser/login': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-2' }), { cookies: tasselliGrantCookies({ client: 'binding-2' }) })],
    'POST /auth/session/browser/logout': [() => (asked(), new Promise<Response>(() => undefined))],
  });
  await run(async (context) => signedInJar(context));
  const [timer, original] = [globalThis.setTimeout, console.error];
  const logged: string[] = [];
  console.error = (line: string) => void logged.push(line);
  // The five seconds pass once the host has the logout, which it never answers.
  globalThis.setTimeout = ((action: () => void, ms?: number) => (ms === 5_000 ? void sent.then(action) : timer(action, ms))) as typeof setTimeout;
  try {
    const answer = await run((context, event) => session.establishSession(event, context, { userId: tasselliTestUserId, proof: 'login-proof' }));
    assert.strictEqual(answer.status, 'signedIn');
    assert.match(logged[0] ?? '', /Logout of the replaced session failed: Bff\.BackendUnavailable$/);
  } finally {
    globalThis.setTimeout = timer;
    console.error = original;
  }
});

test('a header the session cannot send is named in the error, never quoted, whoever gave it', async () => {
  const value = 'credential-of-the-session\nsecond-line';
  const usual = sealedContext();
  const csrf = { writeHeaders: () => ({ 'X-Own-CSRF': value }), current: () => true, adopt: () => undefined, rejected: () => false, forget: () => undefined };
  const cases: [string, Partial<SessionOptions<Drafts>>, SessionRequestOptions][] = [
    ['X-Page', {}, { headers: { 'X-Page': value } }],
    ['Cookie', { session: { ...usual, requestHeaders: () => ({ Cookie: value }) } }, {}],
    ['X-Own-CSRF', { csrf }, {}],
    ['X-Step-Up', {}, { proof: { header: 'X-Step-Up', value } as SessionRequestOptions['proof'] }],
  ];
  for (const [name, options, request] of cases) {
    const { session, run, calls } = setup({}, options);
    const error = await run(async (context, event) => {
      signedInJar(context);
      return session.upstream(event, context, '/orders', { method: 'POST', body: {}, ...request });
    }).then(() => assert.fail('must throw'), (reason: unknown) => reason as Error);
    assert.instanceOf(error, TypeError, name);
    assert.strictEqual(error.message, `The header "${name}" has a value that HTTP does not allow.`);
    assert.notMatch(`${error.stack} ${String(error.cause)}`, /credential|second-line/, name);
    assert.deepEqual(calls(), [], name);
  }
});

test('a render that refreshes reads the renewed state once: the loads after the refresh share it', async () => {
  const { session, layer, run, loads, calls } = parallelSetup({
    'GET /auth/identity/state': [tasselliSessionErrorResponse('Authentication.InvalidSession'), stateAnswer(), stateAnswer()],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2', client: 'binding-1' }) })],
  });
  await run(async (context) => signedInJar(context));
  const { event, loads: two } = loads(2);
  const read = (load: TestRequestEvent) => layer.withContext(load, (context) => session.readState(load, context));
  assert.strictEqual((await read({ ...event } as TestRequestEvent)).status, 'authenticated', 'the hook refreshes a lapsed session');
  assert.deepEqual((await Promise.all(two.map(read))).map((state) => state.status), ['authenticated', 'authenticated']);
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/session/browser/refresh', 'GET /auth/identity/state']);
});

test('after a sign-in the state is read once for the new session; a lost sign-in answer reads again', async () => {
  const userId = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
  const { session, run, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer(), contextAnswer('csrf-2', [])],
    'POST /auth/session/browser/login': [
      tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-l', session: { userId } }), { cookies: [...tasselliGrantCookies(), client('binding-2')] }),
      new Response('down', { status: 503 }),
    ],
    'GET /auth/identity/state': [stateAnswer({ userId }), stateAnswer({ userId }), stateAnswer({ userId })],
  });
  await run(async (context, event) => {
    await session.establishSession(event, context, { userId, proof: 'login-proof' });
    await session.readState(event, context);
    await session.readState(event, context);
  });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/session/browser/login', 'GET /auth/identity/state']);
  await run(async (context, event) => {
    await rejected(session.establishSession(event, context, { userId, proof: 'again' }));
    await session.readState(event, context);
    await session.readState(event, context);
  });
  assert.deepEqual(calls().slice(3).filter((call) => call === 'GET /auth/identity/state'), ['GET /auth/identity/state', 'GET /auth/identity/state'], 'after a lost write every read asks again');
});

const held = () => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let arrive!: () => void;
  const arrived = new Promise<void>((resolve) => (arrive = resolve));
  return { release, released, arrive, arrived };
};

test('a refused refresh with calls waiting for it: one refresh is sent, every call answers 401 and the token is gone', async () => {
  const gate = held();
  const { session, layer, run, loads, calls, unauthorized } = parallelSetup({
    'POST /auth/session/browser/refresh': [
      async () => {
        gate.arrive();
        await gate.released;
        return tasselliSessionErrorResponse('Authentication.InvalidSession');
      },
    ],
  });
  await run(async (context) => signedInJar(context, Date.now() - 1));
  const answers = loads(3).loads.map((load) => layer.withContext(load, (context) => session.authenticatedUpstream(load, context, '/orders')).catch((error: unknown) => error));
  await gate.arrived;
  await pause(10);
  gate.release();
  const errors = (await Promise.all(answers)) as AppError[];
  assert.deepEqual(errors.map((error) => [error.code, error.status]), Array.from({ length: 3 }, () => ['Bff.SessionExpired', 401]));
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh'], 'the refused token is never sent again');
  assert.strictEqual(unauthorized.length, 1, 'the call that was refused ends the session');
  await run(async (context) => {
    assert.notProperty(context.cookies, `${prefix}refresh`);
    assert.isUndefined(context.refreshRetry);
  });
});

test('a lost refresh answer with a call waiting for it: the waiting call sends the same request id', async () => {
  const gate = held();
  const { session, layer, run, loads, requests, calls } = parallelSetup({
    'POST /auth/session/browser/refresh': [
      async () => {
        gate.arrive();
        await gate.released;
        throw new TypeError('connection reset');
      },
      tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2', client: 'binding-1' }) }),
    ],
    'GET /orders': [tasselliSessionResponse({ n: 1 })],
  });
  await run(async (context) => signedInJar(context, Date.now() - 1));
  const answers = loads(2).loads.map((load) => layer.withContext(load, (context) => session.authenticatedUpstream(load, context, '/orders')).catch((error: unknown) => error));
  await gate.arrived;
  gate.release();
  // Whichever call opened first sends the refresh whose answer is lost; the other one sends it again and reads.
  const settled = await Promise.all(answers);
  const lostCall = settled.find((answer) => answer instanceof AppError) as AppError | undefined;
  const readCall = settled.find((answer) => !(answer instanceof AppError)) as { data: unknown } | undefined;
  assert.strictEqual(lostCall?.code, 'Bff.BackendUnavailable', 'the call whose refresh answer was lost');
  assert.deepEqual(readCall?.data, { n: 1 }, 'the other call');
  assert.deepEqual(calls(), ['POST /auth/session/browser/refresh', 'POST /auth/session/browser/refresh', 'GET /orders']);
  const [lost, resent] = await Promise.all(requests.slice(0, 2).map((request) => request.json() as Promise<{ requestId: string }>));
  assert.strictEqual(resent!.requestId, lost!.requestId);
});

test('a reference the action holds across a session call that took in what another call stored stays live', async () => {
  const gate = held();
  const { session, layer, run, loads } = parallelSetup({
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2', client: 'binding-1' }) })],
    'GET /orders': [tasselliSessionResponse({})],
  });
  await run(async (context) => signedInJar(context, Date.now() - 1));
  const [mine, other] = loads(2).loads;
  const holding = layer.withContext(mine!, async (context) => {
    const product = context.product;
    const drafts = context.product.mine;
    await gate.released;
    // The refresh takes in the other call's draft under the lock.
    await session.authenticatedUpstream(mine!, context, '/orders');
    product.theme = 'held';
    drafts.push({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'mine' });
  });
  await layer.withContext(other!, async (context) => void context.product.mine.push({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'other' }));
  gate.release();
  await holding;
  await run(async (context) => assert.deepEqual(context.product, { mine: [{ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'other' }, { userId: '0f8fad5b-d9cb-469f-a165-70867728950e', text: 'mine' }], theme: 'held' }));
});

test('an access cookie that lapses while the call waits for the lock is still refreshed, once', async () => {
  const gate = held();
  const { session, layer, run, loads, calls, requests } = parallelSetup({
    'GET /auth/session/browser/context': [
      async () => {
        gate.arrive();
        await gate.released;
        return contextAnswer('csrf-2');
      },
    ],
    'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ access: 'a2', client: 'binding-1' }) })],
    'GET /orders': [tasselliSessionResponse({ n: 1 })],
  });
  await run(async (context) => signedInJar(context, Date.now() + 40));
  const [binder, reader] = loads(2).loads;
  // The first call binds again and holds the lock while its answer is out.
  const binding = layer.withContext(binder!, async (context) => {
    delete context.backendCsrf;
    await session.ensureBinding(binder!, context);
  });
  await gate.arrived;
  const read = layer.withContext(reader!, (context) => session.authenticatedUpstream(reader!, context, '/orders'));
  await pause(60);
  gate.release();
  await binding;
  assert.deepEqual((await read).data, { n: 1 });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/session/browser/refresh', 'GET /orders']);
  assert.include(requests[2]!.headers.get('cookie')!, `${prefix}access=a2`);
});

test('a proof held under a binding that a parallel call replaced is never sent: the spend answers 409', async () => {
  const gate = held();
  const { session, layer, run, loads, calls } = parallelSetup({
    'GET /orders': [
      async () => {
        await gate.released;
        return tasselliSessionResponse({}, { cookies: [client('binding-2')] });
      },
    ],
    'POST /orders': [tasselliSessionResponse({})],
  });
  let binding: string | null | undefined;
  await run(async (context, event) => {
    signedInJar(context);
    binding = session.strategy.binding?.(event, context);
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding };
  });
  const [rebinding, spending] = loads(2).loads;
  const replaced = layer.withContext(rebinding!, (context) => session.call(rebinding!, context, '/orders'));
  const spend = layer.withContext(spending!, async (context) => {
    await replaced;
    // As /elevation spends a held proof: marked used and stored before the send.
    context.stepUp!.used = true;
    await layer.checkpoint(spending!, context);
    return session.upstream(spending!, context, '/orders', { method: 'POST', body: {}, proof: { value: 'proof-1', header: 'X-Tasselli-Step-Up', binding: context.stepUp!.binding ?? null } });
  });
  gate.release();
  const error = await rejected(spend);
  assert.deepEqual([error.code, error.status], ['Bff.ContextConflict', 409]);
  assert.deepEqual(calls(), ['GET /orders'], 'the proof never left');
  await run(async (context) => {
    assert.isUndefined(context.stepUp, 'the binding change dropped the proof');
    assert.strictEqual(context.cookies[`${prefix}client`]?.value, 'binding-2');
  });
});

test('a refresh cookie that lapses while the call waits for the lock ends the session with its hooks, and sends nothing', async () => {
  const gate = held();
  const { session, layer, run, loads, calls, unauthorized } = parallelSetup({
    'GET /auth/session/browser/context': [
      async () => {
        gate.arrive();
        await gate.released;
        return contextAnswer('csrf-2');
      },
    ],
  });
  // Long enough for both calls to start before it, also on a busy machine.
  const lapse = Date.now() + 1000;
  await run(async (context) => {
    signedInJar(context, Date.now() - 1);
    context.cookies[`${prefix}refresh`]!.expiresAt = lapse;
  });
  const [binder, reader] = loads(2).loads;
  const binding = layer.withContext(binder!, async (context) => {
    delete context.backendCsrf;
    await session.ensureBinding(binder!, context);
  });
  await gate.arrived;
  const read = layer.withContext(reader!, (context) => session.authenticatedUpstream(reader!, context, '/orders'));
  while (Date.now() <= lapse) await pause(20);
  gate.release();
  await binding;
  const error = await rejected(read);
  assert.deepEqual([error.code, error.status], ['Bff.SessionExpired', 401]);
  assert.strictEqual(unauthorized.length, 1, 'the call that saw the lapse runs the hooks');
  assert.deepEqual(calls(), ['GET /auth/session/browser/context'], 'no refresh is sent');
});

test('the internal identity listeners see every event with the id the browser opened the context under', async () => {
  const { session, layer, run } = setup({
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null, { cookies: [tasselliCookieDeletion(`${prefix}access`)] })],
  });
  const seen: string[] = [];
  identityListeners.get(session)!.add((_event, context, name) => {
    const access = flowAccess.get(layer)!;
    seen.push(`${name} ${access.openedId(context) === opened ? 'opened' : 'other'} ${access.id(context) === opened ? 'same' : 'rotated'}`);
  });
  identityListeners.get(session)!.add(() => {
    throw new Error('a broken listener');
  });
  let opened: string | undefined;
  await run(async (context) => {
    signedInJar(context);
  });
  const original = console.error;
  const logged: string[] = [];
  console.error = (line: string) => void logged.push(line);
  try {
    await run(async (context, event) => {
      opened = event.cookies.get('__Host-app-context');
      await session.signOut(event, context);
    });
  } finally {
    console.error = original;
  }
  assert.deepEqual(seen, ['signOut opened rotated'], 'the sign-out rotated the context first; the listener still gets the presented id');
  assert.match(logged[0] ?? '', /Identity listener failed: Error$/, 'a throwing listener is logged and the sign-out goes on');
});

test('the access member reads the remembered factor and the relaxations of Tasselli 0.34, and refuses anything else', () => {
  const read = (access: unknown) => parseAuthenticationState(tasselliAuthenticationState({ access })).access;
  const base = { zone: null, reason: null };
  const end = new Date(Date.now() + 86_400_000).toISOString();
  assert.deepEqual(read({ ...base, rememberedFactor: { active: true, expiresAt: end, scope: 'anyNetwork' }, relaxations: ['rememberedFactor'] }), { ...base, rememberedFactor: { active: true, expiresAt: end, scope: 'anyNetwork' }, relaxations: ['rememberedFactor'] });
  assert.deepEqual(read({ ...base, rememberedFactor: { active: false }, relaxations: [] }), { ...base, rememberedFactor: { active: false, expiresAt: null, scope: null }, relaxations: [] });
  // A session admitted by a grant the host can no longer find: active, with no end and no scope.
  assert.deepEqual(read({ ...base, rememberedFactor: { active: true, expiresAt: null } })!.rememberedFactor, { active: true, expiresAt: null, scope: null });
  assert.deepEqual(read(base), base);
  for (const bad of [{ rememberedFactor: { active: 'yes' } }, { rememberedFactor: { active: true, scope: 'everywhere' } }, { rememberedFactor: { active: true, expiresAt: 'soon' } }, { rememberedFactor: [] }, { relaxations: 'rememberedFactor' }, { relaxations: [1] }]) {
    assert.throws(() => read({ ...base, ...bad }), AppError, undefined, JSON.stringify(bad));
  }
});
