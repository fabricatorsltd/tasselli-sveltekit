import { assert, test } from 'vitest';
import { actionConfirmation, ceremonyTable, createCeremonies, emailConfirmation, emailConfirmationCode, emailConfirmationCodeOperations, emailConfirmationForm, emailConfirmationOperation, field, linkPageHeaders, normalizeEmailCode, passkeyIdentifierLogin, providerReauthentication, providerReauthenticationOperation, tasselliCeremonies, oidcBegin, oidcNative, oidcResume, type CeremonyEntry, type CeremonyTable } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { AppError } from '../../tasselli-bff/src/internal/app-error.ts';
import { sealFlow, unsealFlow } from '../../tasselli-bff/src/internal/crypto.ts';
import { recordName } from '../../tasselli-bff/src/internal/record-name.ts';
import type { RouteMatcher, UpstreamObservation } from './transport.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { defineProvider, google, microsoft, providerRegistry } from './providers.ts';
import { createSession, sealedContext, tasselliBridgeCookies } from './session.ts';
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
    providers: ['google'],
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.padEnd(43, '01234'),
    singleNode: 'true',
  }),
  { sealedContext: true },
);
const withGoogle = config;

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);
type Answer = { status: number; body: any; response: Response };

const prefix = '__Host-tasselli-';
const providers = providerRegistry([google()]);
const authorizeUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y';
const in5 = () => new Date(Date.now() + 300_000).toISOString();
const client = (value = 'binding-1') => tasselliCookie(`${prefix}client`, value, { maxAge: 30 * 86_400 });
const contextAnswer = () => tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [client()] });
const stateAnswer = () => tasselliSuccessResponse(tasselliAuthenticationState());
const withCookies = (value: unknown, cookies: string[]) => {
  const headers = new Headers();
  for (const line of cookies) headers.append('set-cookie', line);
  return tasselliSuccessResponse(value, { headers });
};
const signedInAnswer = () => withCookies(tasselliLoginSignedIn({ csrfToken: 'csrf-2' }), tasselliGrantCookies({ client: 'binding-2' }));
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

const settings = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
  stateDirectory: '/var/lib/app',
  stateKey: 'q'.padEnd(43, '01234'),
  singleNode: 'true',
};
const withoutProviders = defineBffConfig(() => settings, { sealedContext: true });
const googleTable = () => ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } });

function setup(routes: Record<string, Handler[]>, options: { contextSameSite?: 'lax' | 'none'; table?: CeremonyTable; config?: typeof config; stateCheck?: (identity: { userId: string; product: unknown }) => boolean; stateProduct?: (value: unknown) => unknown; store?: ReturnType<typeof memoryContextStore>; routes?: RouteMatcher[]; shapeState?: () => { body: unknown }; registry?: typeof providers; strategy?: ReturnType<typeof sealedContext>; returnTarget?: (view: string) => string | undefined; observe?: (observation: UpstreamObservation) => void } = {}) {
  const table = options.table ?? googleTable();
  const config = options.config ?? withGoogle;
  const store = options.store ?? memoryContextStore();
  const layer = createContextLayer({ config, store, ...(options.contextSameSite ? { contextCookie: { sameSite: options.contextSameSite } } : {}) });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const session = createSession({ layer, ...(options.strategy ? { session: options.strategy } : {}), transport: { config, send: fake.send, routes: [...(options.routes ?? []), ...table.routes], ...(options.observe ? { observe: options.observe } : {}) }, ...(options.stateCheck ? { stateCheck: options.stateCheck } : {}), ...(options.stateProduct ? { stateProduct: options.stateProduct } : {}) });
  const elevation = createElevation({ session });
  const ceremonies = createCeremonies({ config, session, elevation, table, providers: options.registry ?? providers, oidc: { returnPath: '/login/oidc' }, ...(options.returnTarget ? { returnTarget: options.returnTarget } : {}), ...(options.shapeState ? { shapeState: options.shapeState } : {}) });
  let id: string | undefined;
  let idSameSite: unknown = 'lax';
  let csrf: string | undefined;
  // The browser's other cookies with their SameSite: a cross-site request (a provider's form_post) carries only the
  // SameSite=None ones, never the Lax context cookie.
  const jar = new Map<string, { value: string; sameSite: unknown }>();

  async function send(handler: (event: any) => Promise<Response> | Response, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string; crossSite?: boolean }) {
    const cookies: Record<string, string> = id && (!init.crossSite || idSameSite === 'none') ? { '__Host-app-context': id } : {};
    for (const [name, cookie] of jar) if (!init.crossSite || cookie.sameSite === 'none') cookies[name] = cookie.value;
    const event = requestEvent({ url: init.url ?? 'https://app.example/api/x', method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === '__Host-app-context').at(-1);
    if (write?.value) {
      id = write.value;
      idSameSite = write.options?.sameSite;
    }
    for (const item of event.cookieWrites) {
      if (item.name === '__Host-app-context') continue;
      if (item.value === undefined) jar.delete(item.name);
      else jar.set(item.name, { value: item.value, sameSite: item.options?.sameSite });
    }
    lastWrites = event.cookieWrites;
    return response;
  }
  let lastWrites: { name: string; value: string | undefined; options: Record<string, unknown> | undefined }[] = [];

  async function state() {
    const body = await (await send(ceremonies.getState, {})).json();
    csrf = body.csrf;
    return body;
  }

  async function op(path: string, body: unknown = {}, options: { requestId?: string; headers?: Record<string, string>; method?: string; raw?: string } = {}): Promise<Answer> {
    if (!csrf) await state();
    const response = await send(ceremonies.operation(path), {
      method: options.method ?? 'POST',
      url: `https://app.example/api${path}`,
      headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': options.requestId ?? newId(), ...options.headers },
      body: options.raw ?? JSON.stringify(body),
    });
    const json = await response.json();
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json, response };
  }

  const withContext = async <T>(action: (context: Ctx, event: ReturnType<typeof requestEvent>) => T | Promise<T>): Promise<T> => {
    if (!id) await state();
    const event = requestEvent({ cookies: { '__Host-app-context': id! } });
    return layer.withContext(event, async (context) => action(context, event));
  };

  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { ceremonies, session, store, send, state, op, withContext, calls, requests: fake.calls, csrf: () => csrf, setCsrf: (value: string) => void (csrf = value), browser: () => id, adopt: (browser: string, token: string) => void ((id = browser), (csrf = token)), jar, writes: () => lastWrites };
}

function signedIn(context: Ctx) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

const json = async (request: Request) => JSON.parse(await request.clone().text());
// A Tasselli link token in its canonical spelling (the last character of each part has its unused bits clear).
const canonicalToken = `${'s'.repeat(21)}g.${'t'.repeat(42)}w`;

test('the state carries the session state, the synchronizer token and a failed flow', async () => {
  const { state, withContext } = setup({});
  const first = await state();
  assert.deepEqual(Object.keys(first).sort(), ['csrf', 'status']);
  assert.strictEqual(first.status, 'anonymous');
  assert.match(first.csrf, /^[A-Za-z0-9_-]{43}$/);
  await withContext((context) => void (context.flowError = 'Bff.OidcCallbackRejected'));
  assert.strictEqual((await state()).flowError, 'Bff.OidcCallbackRejected');
});

test('admission refuses every malformed write before anything is sent', async () => {
  const { op, calls } = setup({});
  const cases: [string, Parameters<typeof op>[2] & { body?: unknown }, string, number][] = [
    ['no origin', { headers: { origin: '' } }, 'Bff.CsrfRejected', 403],
    ['another origin', { headers: { origin: 'https://evil.example' } }, 'Bff.CsrfRejected', 403],
    ['cross-site', { headers: { 'Sec-Fetch-Site': 'cross-site' } }, 'Bff.CsrfRejected', 403],
    ['wrong token', { headers: { 'x-app-csrf': 'x'.repeat(43) } }, 'Bff.CsrfRejected', 403],
    ['text body', { headers: { 'content-type': 'text/plain' } }, 'Bff.JsonRequired', 415],
    ['short request id', { requestId: 'short' }, 'Bff.InvalidRequestId', 400],
    ['request id with a dot', { requestId: 'a.'.repeat(12) }, 'Bff.InvalidRequestId', 400],
    ['too large', { raw: JSON.stringify({ login: 'x'.repeat(70_000) }) }, 'Bff.InputTooLarge', 413],
    ['not JSON', { raw: '{' }, 'Bff.InvalidInput', 400],
    ['an array', { raw: '[]' }, 'Bff.InvalidInput', 400],
    ['an unknown field', { body: { login: 'a@b.c', extra: 1 } }, 'Bff.InvalidInput', 400],
    ['a prototype field', { raw: '{"login":"a@b.c","__proto__":{"x":1}}' }, 'Bff.InvalidInput', 400],
    ['a missing field', { body: {} }, 'Bff.InvalidInput', 400],
    ['a wrong type', { body: { login: 7 } }, 'Bff.InvalidInput', 400],
    ['a Kit field from the browser', { body: { login: 'a@b.c', requestId: 'x' } }, 'Bff.InvalidInput', 400],
  ];
  for (const [label, options, code, status] of cases) {
    const answer = await op('/login/email-link', options.body ?? { login: 'a@b.c' }, options);
    assert.deepEqual([answer.body.code, answer.status], [code, status], label);
    assert.strictEqual(answer.response.headers.get('cache-control'), 'private, no-store');
  }
  assert.deepEqual(calls(), []);
});

test('a GET or another method is refused on a write, and a read accepts only GET', async () => {
  const { op } = setup({});
  assert.strictEqual((await op('/login/email-link', { login: 'a@b.c' }, { method: 'PUT' })).body.code, 'Bff.MethodNotAllowed');
  assert.strictEqual((await op('/factors/recovery-codes', {}, { method: 'DELETE' })).body.code, 'Bff.MethodNotAllowed');
  assert.strictEqual((await op('/factors', {}, { method: 'POST' })).body.code, 'Bff.MethodNotAllowed');
});

test('a login step forwards the browser user agent and another write does not', async () => {
  const { op, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    'POST /auth/identity/login/browser/email-link': [tasselliSuccessResponse({}, { status: 202 })],
  });
  await op('/login/email-link', { login: 'ada@example.com' }, { headers: { 'user-agent': 'Browser/1.0' } });
  await op('/login/password', { login: 'ada@example.com', password: 'correct horse' }, { headers: { 'user-agent': 'Browser/1.0' } });
  const agent = (path: string) => requests.find((request) => new URL(request.url).pathname === path)!.headers.get('user-agent');
  assert.notStrictEqual(agent('/auth/identity/login/browser/email-link'), 'Browser/1.0');
  assert.strictEqual(agent('/auth/identity/login/browser/password'), 'Browser/1.0');
});

test('the observer names a login step sign_in and the binding bind; another anonymous write has no operation', async () => {
  const seen: UpstreamObservation[] = [];
  const { op } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/identity/login/browser/password': [signedInAnswer()],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
      'POST /auth/identity/login/browser/email-link': [tasselliSuccessResponse({}, { status: 202 })],
    },
    { observe: (observation) => void seen.push(observation) },
  );
  await op('/login/email-link', { login: 'ada@example.com' });
  await op('/login/password', { login: 'ada@example.com', password: 'correct horse' });
  const reported = seen.map(({ method, status, operation, outcome }) => ({ method, status, operation, outcome }));
  assert.deepInclude(reported, { method: 'GET', status: 200, operation: 'bind', outcome: 'ok' });
  assert.deepInclude(reported, { method: 'POST', status: 202, operation: undefined, outcome: 'ok' });
  assert.deepInclude(reported, { method: 'POST', status: 200, operation: 'sign_in', outcome: 'ok' });
  assert.strictEqual(seen.filter((observation) => observation.operation === 'sign_in').length, 1);
  for (const observation of seen) assert.notInclude(JSON.stringify(observation), 'ada@example.com');
});

test('a password login binds, signs in, rotates the token and answers the state', async () => {
  const { op, calls, requests, csrf, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await state();
  const before = csrf();
  const answer = await op('/login/password', { login: 'ada@example.com', password: 'correct horse' });
  assert.strictEqual(answer.status, 200);
  assert.deepEqual(answer.body.value, { status: 'signedIn', userId: tasselliTestUserId });
  assert.strictEqual(answer.body.state.status, 'authenticated');
  assert.notStrictEqual(answer.body.state.csrf, before, 'the sign-in rotated the synchronizer token');
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/identity/login/browser/password', 'GET /auth/identity/state']);
  const sent = await json(requests[1]!);
  assert.deepEqual(Object.keys(sent).sort(), ['login', 'password', 'requestId']);
  assert.match(sent.requestId, /^[A-Za-z0-9_-]{43}$/);
  assert.strictEqual(requests[1]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.notInclude(JSON.stringify(answer.body), 'csrf-2', 'the backend token never reaches the browser');
});

test('persistent, context and login information are passed only when the browser sends them', async () => {
  const { op, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await op('/login/password', { login: 'a', password: 'p', persistent: false, context: { invite: 'i' }, loginInformation: { deviceName: 'Laptop' } });
  const sent = await json(requests[1]!);
  assert.deepEqual([sent.persistent, sent.context, sent.loginInformation], [false, { invite: 'i' }, { deviceName: 'Laptop' }]);
});

test('a login step keeps its request id across a 5xx and a 409 Conflict and drops it on another 4xx', async () => {
  const { op, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [
      new Response(null, { status: 503 }),
      new Response(null, { status: 503 }),
      tasselliErrorResponse('Authentication.Conflict', { status: 409 }),
      tasselliErrorResponse('Authentication.InvalidCredentials', { status: 400 }),
      tasselliErrorResponse('Authentication.InvalidCredentials', { status: 400 }),
    ],
  });
  const body = { login: 'a', password: 'p' };
  assert.strictEqual((await op('/login/password', body, { requestId: 'browser-request-0001' })).status, 503);
  assert.strictEqual((await op('/login/password', body, { requestId: 'browser-request-0001' })).status, 503, 'the same browser request runs the held step again');
  assert.strictEqual((await op('/login/password', body)).body.code, 'Authentication.Conflict');
  assert.strictEqual((await op('/login/password', body)).body.code, 'Authentication.InvalidCredentials');
  assert.isUndefined(await withContext((context) => context.loginStep), 'a refusal ends the step');
  await op('/login/password', body);
  const ids = await Promise.all(requests.slice(1).map(async (request) => (await json(request)).requestId));
  assert.strictEqual(ids.length, 5);
  assert.strictEqual(ids[1], ids[0], 'kept across the 5xx, for the same browser request id');
  assert.strictEqual(ids[2], ids[0], 'and for a new one');
  assert.strictEqual(ids[3], ids[0], 'kept across 409 Conflict');
  assert.notStrictEqual(ids[4], ids[0], 'new after a refusal');
});

test('an unknown outcome is repeated only for a held login step; other writes answer OutcomeUnknown', async () => {
  const { op, withContext, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [new Response(null, { status: 503 })],
    'POST /auth/identity/login/browser/email-link': [new Response(null, { status: 503 })],
  });
  await op('/login/password', { login: 'a', password: 'p' }, { requestId: 'browser-request-0009' });
  await withContext((context) => void delete context.loginStep);
  const lapsed = await op('/login/password', { login: 'a', password: 'p' }, { requestId: 'browser-request-0009' });
  assert.deepEqual([lapsed.body.code, lapsed.status], ['Bff.OutcomeUnknown', 409], 'without its held step id the write is not sent again');
  await op('/login/email-link', { login: 'a@b.c' }, { requestId: 'browser-request-0010' });
  assert.strictEqual((await op('/login/email-link', { login: 'a@b.c' }, { requestId: 'browser-request-0010' })).body.code, 'Bff.OutcomeUnknown');
  assert.strictEqual(calls().filter((call) => call.startsWith('POST')).length, 2);
});

test('a login step never replaces a legacy login waiting for completeSession', async () => {
  const { op, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [new Response(null, { status: 503 })],
  });
  const legacy = { userId: '0f8fad5b-d9cb-469f-a165-70867728950e', proof: 'login-proof', requestId: 'q'.repeat(43), expiresAt: Date.now() + 60_000 };
  await withContext((context) => void (context.loginRetry = { ...legacy }));
  await op('/login/password', { login: 'a', password: 'p' });
  const held = await withContext((context) => ({ retry: context.loginRetry, step: context.loginStep?.key }));
  assert.deepEqual(held.retry, legacy);
  assert.match(held.step!, /^\/login\/password:/);
});

test('a changed input is another step with another request id', async () => {
  const { op, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [new Response(null, { status: 503 }), new Response(null, { status: 503 })],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  await op('/login/password', { login: 'b', password: 'p' });
  assert.notStrictEqual((await json(requests[1]!)).requestId, (await json(requests[2]!)).requestId);
});

test('a second factor continues with the pending continuation and signs in', async () => {
  const { op, requests, calls, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['totp'] }))],
    'POST /auth/identity/login/browser/second-factor/totp': [signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  const first = await op('/login/password', { login: 'a', password: 'p' });
  assert.deepEqual([first.body.value.status, first.body.state.status], ['secondFactorRequired', 'second-factor-required']);
  assert.notInclude(JSON.stringify(first.body), 'cont-1', 'the continuation stays in the context');
  const second = await op('/login/second-factor/totp', { code: '123456' });
  assert.strictEqual(second.body.state.status, 'authenticated');
  const sent = await json(requests[2]!);
  assert.deepEqual([sent.continuation, sent.code], ['cont-1', '123456']);
  assert.match(sent.requestId, /^[A-Za-z0-9_-]{43}$/);
  assert.isUndefined(await withContext((context) => context.pending));
  assert.strictEqual(calls().length, 4);
});

test('a second factor without a pending login is refused before the send', async () => {
  const { op, calls } = setup({});
  const answer = await op('/login/second-factor/totp', { code: '123456' });
  assert.deepEqual([answer.body.code, answer.status], ['Bff.FlowExpired', 409]);
  assert.deepEqual(calls(), []);
});

test('a passkey login holds the challenge, never sends the completion twice and answers no challenge id', async () => {
  const challenge = { challengeId: 'ch-1', publicKey: { challenge: 'abc' }, expiresAt: in5() };
  const { op, requests, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/passkey-login/browser/begin': [tasselliSuccessResponse(challenge)],
    'POST /auth/identity/passkey-login/browser/complete': [new Response(null, { status: 502 })],
  });
  const begin = await op('/login/passkey');
  assert.isNull(begin.body.state, 'a ceremony start answers no state');
  assert.deepEqual(begin.body.value, { publicKey: { challenge: 'abc' }, expiresAt: challenge.expiresAt });
  const first = await op('/login/passkey/complete', { credential: { id: 'cred' } });
  assert.strictEqual(first.status, 502);
  const retry = await op('/login/passkey/complete', { credential: { id: 'cred' } });
  assert.deepEqual([retry.body.code, retry.status], ['Bff.ChallengeExpired', 409], 'a spent challenge needs a new begin');
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/identity/passkey-login/browser/begin', 'POST /auth/identity/passkey-login/browser/complete']);
  const sent = await json(requests[2]!);
  assert.deepEqual([sent.challengeId, sent.credential], ['ch-1', { id: 'cred' }]);
  assert.match(sent.requestId, /^[A-Za-z0-9_-]{43}$/);
});

test('a passkey login grant without status signs in', async () => {
  const grant = withCookies(tasselliSessionGrant(), tasselliGrantCookies({ client: 'binding-2' }));
  const { op } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/passkey-login/browser/begin': [tasselliSuccessResponse({ challengeId: 'ch-1', publicKey: {}, expiresAt: in5() })],
    'POST /auth/identity/passkey-login/browser/complete': [grant],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await op('/login/passkey');
  const answer = await op('/login/passkey/complete', { credential: { id: 'cred' } });
  assert.strictEqual(answer.body.value.status, 'signedIn');
});

test('a receipt replays the answer of the same request and refuses another body or path under its id', async () => {
  const { op, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/email-link': [tasselliSuccessResponse({}, { status: 202 })],
  });
  const first = await op('/login/email-link', { login: 'a@b.c' }, { requestId: 'browser-request-0002' });
  const replay = await op('/login/email-link', { login: 'a@b.c' }, { requestId: 'browser-request-0002' });
  assert.deepEqual(replay.body, first.body);
  assert.strictEqual(calls().filter((call) => call.includes('email-link')).length, 1);
  const otherBody = await op('/login/email-link', { login: 'x@b.c' }, { requestId: 'browser-request-0002' });
  assert.deepEqual([otherBody.body.code, otherBody.status], ['Bff.RequestConflict', 409]);
  const otherPath = await op('/password-reset/request', { login: 'a@b.c' }, { requestId: 'browser-request-0002' });
  assert.strictEqual(otherPath.body.code, 'Bff.RequestConflict');
});

test('a refusal below 500 removes the receipt, so the same request id runs again', async () => {
  const { op } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/password-reset/browser/complete': [tasselliErrorResponse('Authentication.PasswordPolicy', { status: 422 }), tasselliSuccessResponse({})],
  });
  const body = { token: canonicalToken, newPassword: 'n' };
  assert.strictEqual((await op('/password-reset/complete', body, { requestId: 'browser-request-0003' })).status, 422);
  assert.strictEqual((await op('/password-reset/complete', body, { requestId: 'browser-request-0003' })).status, 200);
});

test('receipts are capped and lapse', async () => {
  const { op, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/email-link': Array.from({ length: 34 }, () => tasselliSuccessResponse({}, { status: 202 })),
  });
  for (let index = 0; index < 33; index++) await op('/login/email-link', { login: 'a@b.c' });
  assert.strictEqual(await withContext((context) => context.receipts!.length), 32);
  const id = await withContext((context) => {
    context.receipts![31]!.expiresAt = Date.now() - 1;
    return context.receipts![31]!.id;
  });
  assert.strictEqual(await withContext((context) => context.receipts!.length), 31, 'a lapsed receipt is dropped on read');
  assert.strictEqual((await op('/login/email-link', { login: 'a@b.c' }, { requestId: id })).status, 200, 'its id runs again');
});

test('a one-time answer is delivered once, never stored, and a step-up proof goes with the begin only', async () => {
  const enrollment = { challengeId: 'ch-1', sharedSecret: 'SECRETBASE32', provisioningUri: 'otpauth://totp/x', expiresAt: in5() };
  const { op, withContext, requests, calls } = setup({
    'POST /auth/identity/factors/totp/enrollment': [tasselliSuccessResponse(enrollment)],
    'POST /auth/identity/factors/totp/enrollment/complete': [tasselliSuccessResponse({ signInAgainForMfa: false })],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  const begin = await op('/factors/totp/enrollment', { name: 'Phone' }, { requestId: 'browser-request-0004' });
  assert.deepEqual(begin.body, { state: null, value: { sharedSecret: 'SECRETBASE32', provisioningUri: 'otpauth://totp/x', expiresAt: enrollment.expiresAt } });
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-1');
  const replay = await op('/factors/totp/enrollment', { name: 'Phone' }, { requestId: 'browser-request-0004' });
  assert.deepEqual([replay.body.code, replay.status], ['Bff.OneTimeResponseAlreadyDelivered', 409]);
  assert.notInclude(await withContext((context) => JSON.stringify(context)), 'SECRETBASE32');
  const complete = await op('/factors/totp/enrollment/complete', { code: '123456' });
  assert.deepEqual(complete.body.value, { signInAgainForMfa: false });
  assert.deepEqual(await json(requests[1]!), { code: '123456', challengeId: 'ch-1' });
  assert.isNull(requests[1]!.headers.get('x-tasselli-step-up'), 'the completion sends no proof');
  assert.deepEqual(calls(), ['POST /auth/identity/factors/totp/enrollment', 'POST /auth/identity/factors/totp/enrollment/complete', 'GET /auth/identity/state']);
});

test('a step-up proof stays in the context, is never sent to the browser and is spent once', async () => {
  const { op, withContext, requests, calls } = setup({
    'POST /auth/identity/step-up/totp': [tasselliSuccessResponse({ challengeId: 'ch-9', expiresAt: in5() })],
    'POST /auth/identity/step-up/totp/complete': [tasselliSuccessResponse({ proof: 'proof-secret-1', assurance: 'multiFactor', expiresAt: in5() })],
    'DELETE /auth/identity/factors/f-1': [new Response(null, { status: 204 })],
    'DELETE /auth/identity/factors/f-2': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
  });
  await withContext(signedIn);
  const begin = await op('/step-up/totp');
  assert.deepEqual(begin.body, { state: null, value: { expiresAt: begin.body.value.expiresAt } });
  const complete = await op('/step-up/totp/complete', { code: '123456' });
  assert.notInclude(JSON.stringify(complete.body), 'proof-secret-1');
  assert.notProperty(complete.body, 'value');
  assert.strictEqual(await withContext((context) => context.stepUp?.token), 'proof-secret-1');
  const removed = await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  assert.strictEqual(removed.status, 200);
  const again = await op('/factors/remove', { factorId: 'f-2' });
  assert.deepEqual([again.body.code, again.status], ['Bff.StepUpRequired', 409]);
  assert.deepEqual(calls(), [
    'POST /auth/identity/step-up/totp',
    'POST /auth/identity/step-up/totp/complete',
    'GET /auth/identity/state',
    'DELETE /auth/identity/factors/f-1',
    'GET /auth/identity/state',
    'DELETE /auth/identity/factors/f-2',
  ]);
  assert.deepEqual(await json(requests[1]!), { code: '123456', challengeId: 'ch-9' });
  assert.strictEqual(requests[3]!.headers.get('x-tasselli-step-up'), 'proof-secret-1');
  assert.isNull(requests[3]!.headers.get('content-type'), 'a DELETE carries no body');
  assert.isNull(requests[5]!.headers.get('x-tasselli-step-up'), 'never twice');
});

test('a path parameter outside its pattern is refused', async () => {
  const { op, calls } = setup({});
  for (const factorId of ['../state', 'a/b', 'x%2F', '']) {
    assert.strictEqual((await op('/factors/remove', { factorId })).body.code, 'Bff.InvalidInput', factorId);
  }
  assert.deepEqual(calls(), []);
});

test('a replay of a signed-in write needs the session and the same binding', async () => {
  const { op, withContext, calls } = setup({
    'POST /auth/identity/password': [tasselliSuccessResponse({ restrictionLifted: false, otherSessionsRevoked: true })],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer()],
  });
  await withContext(signedIn);
  const body = { currentPassword: 'old', newPassword: 'new' };
  const first = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual(first.body.value, { restrictionLifted: false, otherSessionsRevoked: true });
  const replay = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual(replay.body.value, first.body.value);
  await withContext((context) => void (context.bindingId = 'another-binding'));
  const moved = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual([moved.body.code, moved.status], ['Bff.BindingChanged', 409]);
  await withContext((context) => void (context.cookies = {}));
  const gone = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual([gone.body.code, gone.status], ['Bff.SignInRequired', 401]);
  assert.strictEqual(calls().filter((call) => call === 'POST /auth/identity/password').length, 1);
});

test('a replay after a refresh that rewrites the client cookie answers the stored outcome', async () => {
  const refreshed = withCookies(tasselliSessionGrant({ csrfToken: 'csrf-r' }), tasselliGrantCookies({ client: 'binding-resealed' }));
  const { op, withContext, calls } = setup({
    'POST /auth/identity/password': [tasselliSuccessResponse({ restrictionLifted: false, otherSessionsRevoked: true })],
    'POST /auth/session/browser/refresh': [refreshed],
    'GET /auth/identity/state': [stateAnswer(), tasselliErrorResponse('Authentication.InvalidSession', { status: 401 }), stateAnswer()],
  });
  await withContext(signedIn);
  const body = { currentPassword: 'old', newPassword: 'new' };
  const first = await op('/password/change', body, { requestId: 'browser-request-0006' });
  assert.strictEqual(first.status, 200);
  const replay = await op('/password/change', body, { requestId: 'browser-request-0006' });
  assert.deepEqual([replay.status, replay.body.value], [200, first.body.value]);
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}client`]?.value), 'binding-resealed');
  assert.deepEqual(calls(), ['POST /auth/identity/password', 'GET /auth/identity/state', 'GET /auth/identity/state', 'POST /auth/session/browser/refresh', 'GET /auth/identity/state']);
});

test('reads answer the state and the value', async () => {
  const factors = [{ id: 'f-1', name: 'Phone', method: 'totp', createdAt: in5() }];
  const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/factors': [tasselliSuccessResponse(factors)], 'GET /auth/identity/state': [stateAnswer()] });
  await withContext(signedIn);
  const answer = await (await send(ceremonies.operation('/factors'), {})).json();
  assert.deepEqual(answer.value, factors);
  assert.strictEqual(answer.state.status, 'authenticated');
});

test('an OIDC begin keeps a checked authorization URL and navigate sends the browser there once', async () => {
  const { op, send, ceremonies, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }, { headers: { 'set-cookie': tasselliCookie('__Host-tasselli.oidc.i1', 'v', { sameSite: 'None' }) } })],
  });
  const begin = await op('/oidc/google/begin');
  assert.deepEqual(begin.body, { state: null, value: { navigate: '/api/oidc/navigate' } });
  assert.notInclude(JSON.stringify(begin.body), 'accounts.google.com');
  assert.strictEqual(requests[1]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.property(await withContext((context) => context.cookies), '__Host-tasselli.oidc.i1');
  const first = await send(ceremonies.navigate, {});
  assert.deepEqual([first.status, first.headers.get('location')], [303, authorizeUrl]);
  const second = await send(ceremonies.navigate, {});
  assert.deepEqual([second.status, second.headers.get('location')], [303, '/login/oidc'], 'once');
});

test('an OIDC begin answering a redirect is accepted; a URL off the provider hosts is refused', async () => {
  const { op } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [
      new Response(null, { status: 302, headers: { location: authorizeUrl } }),
      Response.json({ authorizationUrl: 'https://evil.example/auth' }),
      Response.json({ authorizationUrl: 'http://accounts.google.com/auth' }),
      Response.json({}),
    ],
  });
  assert.strictEqual((await op('/oidc/google/begin')).status, 200);
  for (let index = 0; index < 3; index++) {
    const answer = await op('/oidc/google/begin');
    assert.deepEqual([answer.body.code, answer.status], ['Bff.InvalidBackendResponse', 502]);
  }
});

test('an OIDC provider missing from the configuration is unavailable', async () => {
  const { op, calls } = setup({}, { config: withoutProviders });
  const answer = await op('/oidc/google/begin');
  assert.deepEqual([answer.body.code, answer.status], ['Bff.ProviderUnavailable', 409]);
  assert.deepEqual(calls(), []);
});

test('the OIDC callback forwards GET and form_post, keeps the cookies and returns to the pinned page', async () => {
  const continuation = tasselliCookie(`${prefix}continuation`, 'sealed', { maxAge: 300 });
  const { op, send, ceremonies, requests, state, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl })],
    'GET /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: '/login/oidc', 'set-cookie': continuation } })],
    'POST /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: 'https://app.example/login/oidc' } })],
  });
  await op('/oidc/google/begin');
  const back = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c1&state=s1' });
  assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(new URL(requests[2]!.url).search, '?code=c1&state=s1');
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}continuation`]?.value), 'sealed');
  assert.isUndefined((await state()).flowError);

  await op('/oidc/google/begin');
  const form = await send(ceremonies.oidcCallback('google'), {
    url: 'https://app.example/auth/oidc/callback/google',
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://accounts.google.com' },
    body: 'code=c2&state=s2&id_token=x',
  });
  assert.deepEqual([form.status, form.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(await requests[4]!.text(), 'code=c2&state=s2&id_token=x');
  assert.strictEqual(requests[4]!.headers.get('content-type'), 'application/x-www-form-urlencoded');
  assert.isUndefined((await state()).flowError);
});

test('an OIDC login refused because the one factor is a device key of another client keeps that reason until the next flow', async () => {
  const { op, send, ceremonies, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl })],
    'GET /auth/oidc/callback/google': [
      tasselliErrorResponse('Authentication.MfaSetupRequired', { status: 403, type: 5, error: { factorElsewhere: true } }),
      tasselliErrorResponse('Authentication.MfaSetupRequired', { status: 403, type: 5 }),
    ],
  });
  const callback = () => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c' });
  await op('/oidc/google/begin');
  await callback();
  let read = await state();
  assert.deepEqual([read.flowError, read.flowErrorReason], ['Authentication.MfaSetupRequired', 'factorElsewhere']);
  await op('/oidc/google/begin');
  read = await state();
  assert.deepEqual([read.flowError, read.flowErrorReason], [undefined, undefined], 'a new flow clears both');
  await callback();
  read = await state();
  assert.deepEqual([read.flowError, read.flowErrorReason], ['Authentication.MfaSetupRequired', undefined], 'a plain refusal names no reason');
});

test('an OIDC callback is refused without a flow, off a local path, or too large; the page reads why', async () => {
  const { op, send, ceremonies, state, calls, store } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl })],
    'GET /auth/oidc/callback/google': [
      new Response(null, { status: 302, headers: { location: 'https://evil.example/login/oidc' } }),
      new Response(null, { status: 302, headers: { location: '//evil.example/x' } }),
    ],
  });
  const callback = (init = {}) => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c', ...init });
  assert.strictEqual((await callback()).headers.get('location'), '/login/oidc');
  assert.strictEqual(store.records.size, 0, 'a browser without a context gets none from a callback');
  await state();
  await callback();
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired');
  assert.deepEqual(calls(), [], 'no flow, no call');
  for (let index = 0; index < 2; index++) {
    await op('/oidc/google/begin');
    const back = await callback();
    assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc'], 'never the backend location');
    assert.strictEqual((await state()).flowError, 'Bff.OidcCallbackRejected');
  }
  await op('/oidc/google/begin');
  await callback({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://accounts.google.com' }, body: 'x='.padEnd(40_000, 'y') });
  assert.strictEqual((await state()).flowError, 'Bff.InputTooLarge');
  assert.throws(() => ceremonies.oidcCallback('microsoft'), TypeError);
});

// A provider's form_post: a cross-site POST from the provider's origin, carrying only SameSite=None cookies.
const formPostFrom = (origin: string) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin }, crossSite: true });
const formPost = formPostFrom('https://accounts.google.com');
const flowName = '__Host-app-context-oidc';
const stateKey = 'q'.padEnd(43, '01234');

test('a cross-site form_post finishes its flow through the sealed flow cookie, never the Lax context cookie', async () => {
  const { op, send, ceremonies, state, calls, requests, jar, writes, browser, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
    'POST /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: '/login/oidc', 'set-cookie': tasselliCookie(`${prefix}continuation`, 'sealed', { maxAge: 300 }) } })],
  });
  await op('/oidc/google/begin');
  const set = writes().find((write) => write.name === flowName)!;
  assert.deepEqual(set.options, { path: '/', secure: true, httpOnly: true, sameSite: 'none', maxAge: 300 });
  assert.notInclude(set.value!, browser()!, 'the browser never holds the context id outside the context cookie');
  const nonce = await withContext((context) => context.pending?.callbackNonce as string);
  assert.notInclude(set.value!, nonce);
  const opened = (await unsealFlow(stateKey, set.value!)) as { id: string; nonce: string; expiresAt: number };
  assert.deepEqual([opened.id, opened.nonce], [browser(), nonce], 'sealed under the state key: the context and the flow');
  assert.strictEqual(opened.expiresAt, await withContext((context) => context.pending?.expiresAt));
  assert.isUndefined(await unsealFlow('r'.repeat(43), set.value!), 'another key opens nothing');

  const back = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPost });
  assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc']);
  assert.deepEqual(calls().slice(-1), ['POST /auth/oidc/callback/google']);
  assert.strictEqual(await requests.at(-1)!.text(), 'code=c1&state=s1');
  assert.notInclude(requests.at(-1)!.headers.get('cookie') ?? '', 'app-context', 'the browser cookies never reach the backend');
  assert.isFalse(jar.has(flowName), 'a finished flow drops its cookie');
  assert.isUndefined(writes().find((write) => write.name === '__Host-app-context'), 'the context cookie is not set again cross-site');
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}continuation`]?.value), 'sealed');
  const after = await state();
  assert.isUndefined(after.flowError);
  assert.deepEqual(after.oidc, { provider: 'google', purpose: 'login', outcome: 'completed' });

  // The spent cookie, replayed: its flow is gone, so no backend call and nothing changes.
  jar.set(flowName, { value: set.value!, sameSite: 'none' });
  const replay = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPost });
  assert.deepEqual([replay.status, replay.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(calls().filter((call) => call === 'POST /auth/oidc/callback/google').length, 1);
  assert.isUndefined((await state()).flowError, 'a replayed cookie leaves no error behind');
});

test('a form_post finishes a flow that began before the state key changed', async () => {
  let keys: { stateKey: string; stateKeyPrevious?: string } = { stateKey };
  const { op, send, ceremonies, calls, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
    'POST /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: '/login/oidc' } })],
  }, { config: defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', providers: ['google'], stateDirectory: '/var/lib/app', singleNode: 'true', ...keys }), { sealedContext: true }) });
  await op('/oidc/google/begin');
  keys = { stateKey: 'n'.padEnd(43, '01234'), stateKeyPrevious: stateKey };
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPost });
  assert.strictEqual(calls().at(-1), 'POST /auth/oidc/callback/google');
  assert.isUndefined((await state()).flowError);
});

test('a cross-site callback without a live flow cookie reaches no backend and creates or changes nothing', async () => {
  const { op, send, ceremonies, calls, jar, writes, store, browser, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
  });
  const forged = (init: Record<string, unknown> = {}) => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c&state=s', ...formPost, ...init });
  // No cookie at all: a forged post from anywhere.
  assert.strictEqual((await forged()).headers.get('location'), '/login/oidc');
  assert.strictEqual(store.records.size, 0);
  assert.deepEqual(writes(), []);

  await op('/oidc/google/begin');
  const real = jar.get(flowName)!.value;
  const id = browser()!;
  const nonce = await withContext((context) => context.pending?.callbackNonce as string);
  const expiresAt = Date.now() + 60_000;
  const name = await recordName(id);
  const stored = () => store.records.get(name)!.version;
  const version = stored();
  const records = store.records.size;
  const tampered = `${real.slice(0, 20)}${real[20] === 'A' ? 'B' : 'A'}${real.slice(21)}`;
  const forgedValues = {
    'the context id in clear, as an unsealed cookie would hold it': `${id}.${nonce}`,
    'a tampered seal': tampered,
    'another nonce': await sealFlow(stateKey, { id, nonce: 'n'.padEnd(43, '01234'), expiresAt }),
    'an unknown context': await sealFlow(stateKey, { id: 'u'.padEnd(43, '01234'), nonce, expiresAt }),
    'an expired cookie': await sealFlow(stateKey, { id, nonce, expiresAt: Date.now() - 1 }),
    'a malformed id': await sealFlow(stateKey, { id: '../x', nonce, expiresAt }),
    'another key': await sealFlow('r'.repeat(43), { id, nonce, expiresAt }),
    'garbage': 'g'.repeat(600),
  };
  for (const [label, value] of Object.entries(forgedValues)) {
    jar.set(flowName, { value, sameSite: 'none' });
    const back = await forged();
    assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc'], label);
    assert.deepEqual(writes(), [], `no cookie is set for ${label}`);
  }
  // A cross-site GET carries the flow cookie too, but only a form_post is let through it.
  jar.set(flowName, { value: real, sameSite: 'none' });
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=s', crossSite: true });
  // The real cookie from an origin other than the provider's, `null` or none: SvelteKit may trust it, the Kit does not.
  for (const origin of ['https://appleid.apple.com', 'https://evil.example', 'null']) await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c&state=s', ...formPostFrom(origin) });
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c&state=s', method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, crossSite: true });
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/oidc/google/begin'], 'no callback reached the backend');
  assert.strictEqual(stored(), version, 'the context was not written');
  assert.strictEqual(store.records.size, records, 'no record was created');
  assert.strictEqual(await withContext((context) => context.pending?.kind), 'oidc', 'the flow is still waiting for its real callback');

  // An expired flow does not open either, even with a cookie that is still live.
  await withContext((context) => void (context.pending!.expiresAt = Date.now() - 1));
  await forged();
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /auth/oidc/google/begin']);
});

test('with the context cookie overridden to SameSite=None the form_post carries it, and the flow cookie is the same', async () => {
  const { op, send, ceremonies, state, calls, jar, writes } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
      'POST /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: '/login/oidc' } })],
    },
    { contextSameSite: 'none' },
  );
  await state();
  assert.strictEqual(writes().find((write) => write.name === '__Host-app-context')?.options?.sameSite, 'none');
  await op('/oidc/google/begin');
  assert.deepEqual(writes().find((write) => write.name === flowName)?.options, { path: '/', secure: true, httpOnly: true, sameSite: 'none', maxAge: 300 });
  // The provider's origin is still required, context cookie or not.
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPostFrom('https://evil.example') });
  assert.isFalse(calls().includes('POST /auth/oidc/callback/google'));
  const back = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPost });
  assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc']);
  assert.isFalse(jar.has(flowName), 'the finished flow drops its cookie');
  const after = await state();
  assert.isUndefined(after.flowError);
  assert.strictEqual(after.oidc?.outcome, 'completed');
});

test('concurrent form_posts with one flow cookie reach the backend once', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { op, send, ceremonies, calls, jar, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
    'POST /auth/oidc/callback/google': [
      async () => {
        await gate;
        return new Response(null, { status: 302, headers: { location: '/login/oidc' } });
      },
    ],
  });
  await op('/oidc/google/begin');
  const cookie = jar.get(flowName)!;
  const post = () => {
    jar.set(flowName, cookie);
    return send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPost });
  };
  const answers = [post(), post(), post()];
  await new Promise((resolve) => setTimeout(resolve, 10));
  release();
  for (const answer of await Promise.all(answers)) assert.deepEqual([answer.status, answer.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(calls().filter((call) => call === 'POST /auth/oidc/callback/google').length, 1, 'the provider code is sent once');
  const after = await state();
  assert.isUndefined(after.flowError, 'the duplicates find no flow and leave no error');
  assert.strictEqual(after.oidc?.outcome, 'completed');
});

test('a form_post the backend refuses keeps the flow and its cookie and reports why; the real one then finishes', async () => {
  const { op, send, ceremonies, calls, jar, state, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
    'POST /auth/oidc/callback/google': [
      new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }),
      new Response(null, { status: 302, headers: { location: '/login/oidc' } }),
    ],
  });
  await op('/oidc/google/begin');
  const post = () => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c1&state=s1', ...formPost });
  const refused = await post();
  assert.deepEqual([refused.status, refused.headers.get('location')], [303, '/login/oidc']);
  assert.isTrue(jar.has(flowName), 'the flow cookie stays with the flow');
  assert.deepEqual(await withContext((context) => [context.pending?.kind, context.pending?.cancelError, typeof context.pending?.callbackNonce]), ['oidc', true, 'string']);
  assert.strictEqual((await state()).flowError, 'Bff.OidcCallbackRejected');
  await post();
  assert.isFalse(jar.has(flowName));
  const after = await state();
  assert.isUndefined(after.flowError, 'the real callback clears the error');
  assert.strictEqual(after.oidc?.outcome, 'completed');
  assert.strictEqual(calls().filter((call) => call === 'POST /auth/oidc/callback/google').length, 2);
});

test('a bridge flow comes back by form_post through the flow cookie and waits for its resume', async () => {
  const bridgeForm = () => {
    const headers = new Headers({ location: '/identity/oidc/return' });
    headers.append('set-cookie', tasselliCookieDeletion('__Host-tasselli.oidc.b1'));
    headers.append('set-cookie', tasselliCookie('__Host-tasselli.external.b1', 'e', { maxAge: 600 }));
    return new Response(null, { status: 302, headers });
  };
  const { op, send, ceremonies, jar, requests, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/oidc/google/prepare': [Response.json({ continuation: bridgeContinuation })],
      'POST /identity/oidc/google/begin': [bridgeBegin()],
      'POST /auth/oidc/callback/google': [bridgeForm()],
      'POST /identity/oidc/resume': [Response.json({ status: 'registration-required' })],
    },
    { table: bridgeTable() },
  );
  await op('/oidc/google/begin');
  const cookie = jar.get(flowName)!;
  const back = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c&state=y', ...formPost });
  assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc']);
  assert.isFalse(jar.has(flowName), 'the returned flow drops its cookie');
  const flow = await withContext((context) => structuredClone(context.pending));
  assert.deepEqual([flow?.phase, flow?.cookies, flow?.callbackNonce], ['returned', ['__Host-tasselli.external.b1'], undefined]);
  assert.deepEqual((await (await send(ceremonies.getState, {})).json()).oidc, { provider: 'google', purpose: 'login', outcome: 'completed', next: 'resume' });

  // The spent cookie cannot bring a second callback to the returned flow.
  jar.set(flowName, cookie);
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google', body: 'code=c&state=y', ...formPost });
  assert.strictEqual(requests.filter((request) => new URL(request.url).pathname === '/auth/oidc/callback/google').length, 1);
  assert.strictEqual(await withContext((context) => context.pending?.phase), 'returned');
  const resumed = await op('/oidc/resume');
  assert.deepEqual([resumed.status, resumed.body.value], [200, { status: 'registration-required' }]);
});

test('cancel drops the flow cookie with the flow', async () => {
  const { op, send, ceremonies, csrf, jar, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
  });
  await op('/oidc/google/begin');
  assert.isTrue(jar.has('__Host-app-context-oidc'));
  const { flow } = await state();
  const answer = await send(ceremonies.cancel, { method: 'POST', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow }) });
  assert.strictEqual(answer.status, 200);
  assert.isFalse(jar.has('__Host-app-context-oidc'));
});

const runtimeRegistry = providerRegistry([google(), defineProvider({ id: 'github', authorizeHosts: ['github.com'] })]);
const withRuntime = defineBffConfig(() => ({ ...settings, providers: ['google', 'github'] }), { sealedContext: true });
const runtimeTable = () =>
  ceremonyTable({
    entries: {
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
      '/oidc/github/begin': oidcBegin({ provider: 'github', path: '/product/external/github/begin', callbackPath: '/auth/external/callback' }),
    },
  });
const githubUrl = 'https://github.com/login/oauth/authorize?client_id=x&state=y';

test('a fixed callback that names no provider serves the flow in progress, by query and by form_post', async () => {
  const table = runtimeTable();
  assert.strictEqual(table.sharedCallbackPath, '/auth/external/callback');
  assert.strictEqual(table.callbackPath('github'), '/auth/external/callback');
  assert.strictEqual(table.callbackPath('google'), '/auth/oidc/callback/google');
  for (const method of ['GET', 'POST']) assert.isTrue(table.routes.some((route) => route.method === method && route.path.test('/auth/external/callback') && route.redirect), method);
  assert.isFalse(table.routes.some((route) => route.path.test('/auth/oidc/callback/github')), 'no provider path for a provider on the fixed callback');

  const { op, send, ceremonies, state, calls, requests, jar } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/external/github/begin': [Response.json({ authorizationUrl: githubUrl }), new Response(null, { status: 302, headers: { location: githubUrl } })],
      'GET /auth/external/callback': [new Response(null, { status: 302, headers: { location: '/login/oidc' } })],
      'POST /auth/external/callback': [new Response(null, { status: 302, headers: { location: 'https://app.example/login/oidc' } })],
    },
    { table, config: withRuntime, registry: runtimeRegistry },
  );
  assert.throws(() => ceremonies.oidcCallback('github'), TypeError, /fixed OIDC callback/);
  const shared = ceremonies.oidcCallback();

  await op('/oidc/github/begin');
  const query = await send(shared, { url: 'https://app.example/auth/external/callback?code=c1&state=s1' });
  assert.deepEqual([query.status, query.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(new URL(requests.at(-1)!.url).search, '?code=c1&state=s1');
  assert.deepEqual((await state()).oidc, { provider: 'github', purpose: 'login', outcome: 'completed' });

  await op('/oidc/github/begin');
  const form = await send(shared, { url: 'https://app.example/auth/external/callback', body: 'code=c2&state=s2', ...formPostFrom('https://github.com') });
  assert.deepEqual([form.status, form.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(await requests.at(-1)!.text(), 'code=c2&state=s2');
  assert.isFalse(jar.has('__Host-app-context-oidc'));
  assert.isUndefined((await state()).flowError);
  assert.deepEqual(calls().filter((call) => call.includes('/callback')), ['GET /auth/external/callback', 'POST /auth/external/callback']);
});

test('on the fixed callback a form_post comes from the origin of the flow in progress', async () => {
  const registry = providerRegistry([google(), defineProvider({ id: 'github', authorizeHosts: ['github.com'] }), defineProvider({ id: 'gitlab', authorizeHosts: ['gitlab.com'] })]);
  const table = ceremonyTable({
    entries: {
      '/oidc/github/begin': oidcBegin({ provider: 'github', path: '/product/external/github/begin', callbackPath: '/auth/external/callback' }),
      '/oidc/gitlab/begin': oidcBegin({ provider: 'gitlab', path: '/product/external/gitlab/begin', callbackPath: '/auth/external/callback' }),
    },
  });
  const { op, send, ceremonies, state, calls, jar } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/external/github/begin': [Response.json({ authorizationUrl: githubUrl })],
      'POST /auth/external/callback': [new Response(null, { status: 302, headers: { location: '/login/oidc' } })],
    },
    { table, config: defineBffConfig(() => ({ ...settings, providers: ['github', 'gitlab'] }), { sealedContext: true }), registry },
  );
  await op('/oidc/github/begin');
  // gitlab.com is an origin this handler serves, but not the one of the flow in progress.
  await send(ceremonies.oidcCallback(), { url: 'https://app.example/auth/external/callback', body: 'code=c&state=s', ...formPostFrom('https://gitlab.com') });
  assert.isFalse(calls().includes('POST /auth/external/callback'));
  assert.strictEqual((await state()).flowError, 'Bff.CsrfRejected');
  assert.isTrue(jar.has(flowName), 'the flow and its cookie stay');
  await send(ceremonies.oidcCallback(), { url: 'https://app.example/auth/external/callback', body: 'code=c&state=s', ...formPostFrom('https://github.com') });
  assert.deepEqual(calls().filter((call) => call.includes('/callback')), ['POST /auth/external/callback']);
  assert.isUndefined((await state()).flowError);
});

test('a flow reaches the backend only through its own callback handler', async () => {
  const { op, send, ceremonies, state, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
      'POST /product/external/github/begin': [Response.json({ authorizationUrl: githubUrl })],
    },
    { table: runtimeTable(), config: withRuntime, registry: runtimeRegistry },
  );
  await op('/oidc/google/begin');
  await send(ceremonies.oidcCallback(), { url: 'https://app.example/auth/external/callback?code=c&state=s' });
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired', 'a provider-path flow is not served by the fixed callback');
  await op('/oidc/github/begin');
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=s' });
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired', 'a fixed-callback flow is not served by a provider path');
  assert.isFalse(calls().some((call) => call.includes('/callback')));
  assert.throws(() => setup({}).ceremonies.oidcCallback(), TypeError, /fixed OIDC callback/);
});

// A login back from its provider: the host's outcome cookie is in the jar and the page has only to complete it.
const outcome = (value = 'sealed') => tasselliCookie(`${prefix}continuation`, value, { maxAge: 300 });
const backAtHost = (value?: string) => new Response(null, { status: 302, headers: { location: '/login/oidc', 'set-cookie': outcome(value) } });
const spent = (response: Response) => {
  response.headers.append('set-cookie', tasselliCookieDeletion(`${prefix}continuation`));
  return response;
};
const sentOutcome = (request: Request | undefined) => /continuation=([^;]*)/.exec(request?.headers.get('cookie') ?? '')?.[1];

async function returned(routes: Record<string, Handler[]>, options: Parameters<typeof setup>[1] = {}) {
  const harness = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl })],
    'GET /auth/oidc/callback/google': [backAtHost(), backAtHost('second')],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    ...routes,
  }, options);
  const callback = () => harness.send(harness.ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  await harness.op('/oidc/google/begin');
  await callback();
  const cancel = async (flow: string) => {
    const answer = await harness.send(harness.ceremonies.cancel, { method: 'POST', headers: { origin: 'https://app.example', 'x-app-csrf': harness.csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow }) });
    return { status: answer.status, body: await answer.json() };
  };
  return { ...harness, callback, cancel, completions: () => harness.requests.filter((request) => new URL(request.url).pathname.endsWith('/oidc/complete')) };
}

test('a login that came back from its provider is cancelled with the cookie that would complete it', async () => {
  const { state, op, cancel, withContext, completions } = await returned({
    'POST /auth/identity/login/browser/oidc/complete': [() => { throw new Error('no answer'); }, tasselliErrorResponse('Authentication.InvalidProof', { status: 401 })],
  });
  const shown = await state();
  assert.deepEqual([shown.status, shown.oidc], ['anonymous', { provider: 'google', purpose: 'login', outcome: 'completed' }]);
  assert.match(shown.flow, /^[A-Za-z0-9_-]{43}$/, 'the page can name the flow it shows');
  assert.strictEqual((await op('/login/oidc/complete')).status, 503);
  assert.strictEqual((await state()).flow, shown.flow, 'a completion without an answer keeps it');
  const cancelled = await cancel(shown.flow);
  assert.deepEqual([cancelled.status, cancelled.body.state.status], [200, 'anonymous']);
  assert.deepEqual(await withContext((context) => [context.pending, context.loginStep, context.oidcOutcome, Object.keys(context.cookies)]), [undefined, undefined, undefined, [`${prefix}client`]]);
  // The page is opened again: its completion has nothing left to complete.
  assert.strictEqual((await op('/login/oidc/complete')).status, 401);
  assert.deepEqual(completions().map(sentOutcome), ['sealed', undefined]);
});

test('a completion whose answer is lost is repeated by the same browser and signs in', async () => {
  const { op, withContext, completions } = await returned({
    'POST /auth/identity/login/browser/oidc/complete': [() => { throw new Error('no answer'); }, () => spent(signedInAnswer())],
  });
  const requestId = newId();
  assert.strictEqual((await op('/login/oidc/complete', {}, { requestId })).status, 503);
  const answer = await op('/login/oidc/complete', {}, { requestId });
  assert.deepEqual([answer.status, answer.body.state.status], [200, 'authenticated']);
  const [first, second] = completions();
  assert.deepEqual([sentOutcome(first), sentOutcome(second)], ['sealed', 'sealed']);
  assert.strictEqual((await json(first!)).requestId, (await json(second!)).requestId, 'one step for the host');
  assert.deepEqual(await withContext((context) => [context.pending, Object.keys(context.cookies).sort()]), [undefined, ['access', 'client', 'refresh'].map((name) => prefix + name)], 'the flow leaves without the cookies of the session');
});

test('a login that came back and is not completed lapses with its cookie after five minutes', async () => {
  const { op, state, withContext, completions } = await returned({ 'POST /auth/identity/login/browser/oidc/complete': [tasselliErrorResponse('Authentication.InvalidProof', { status: 401 })] });
  const left = await withContext((context) => context.pending!.expiresAt - Date.now());
  assert.isAbove(left, 280_000);
  assert.isAtMost(left, 300_000);
  await withContext((context) => void (context.pending!.expiresAt = Date.now()));
  assert.isUndefined((await state()).flow);
  assert.strictEqual((await op('/login/oidc/complete')).status, 401);
  assert.deepEqual(completions().map(sentOutcome), [undefined]);
});

test('a login that came back ends with a new begin and with another sign-in, and a callback sent again changes nothing', async () => {
  const { op, state, withContext, callback, calls } = await returned({ 'POST /auth/identity/login/browser/password': [signedInAnswer()] });
  await callback();
  assert.strictEqual(calls().filter((call) => call === 'GET /auth/oidc/callback/google').length, 1, 'the provider answer is sent once');
  const shown = await state();
  assert.deepEqual([shown.flowError, shown.oidc?.outcome], [undefined, 'completed']);
  await op('/oidc/google/begin');
  assert.notProperty(await withContext((context) => context.cookies), `${prefix}continuation`);
  await callback();
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}continuation`]?.value), 'second');
  assert.strictEqual((await op('/login/password', { login: 'ada@example.com', password: 'correct horse' })).body.state.status, 'authenticated');
  assert.deepEqual(await withContext((context) => [context.pending, `${prefix}continuation` in context.cookies]), [undefined, false]);
});

test('a refused completion ends the flow when the host took its cookie back, and keeps it when it can be tried again', async () => {
  const { op, state } = await returned({
    'POST /auth/identity/login/browser/oidc/complete': [
      tasselliErrorResponse('Authentication.RateLimited', { status: 429 }),
      () => spent(tasselliErrorResponse('Authentication.AccessDenied', { status: 403 })),
    ],
  });
  assert.strictEqual((await op('/login/oidc/complete')).status, 429);
  assert.isString((await state()).flow);
  assert.strictEqual((await op('/login/oidc/complete')).status, 403);
  assert.isUndefined((await state()).flow);
});

test('an identity without an account keeps its flow through the registration, whose answer completes it or leaves with a cancel', async () => {
  const registration = `AAECAwQFBgcICQoLDA0ODw.${'h'.repeat(42)}g`;
  const lapses = new Date(Date.now() + 10 * 60_000).toISOString();
  const table = ceremonyTable({ entries: {
    '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
    '/register': { kind: 'write', access: 'anonymous', method: 'POST', path: '/product/register', fields: { name: field.text(40) } },
  } });
  const notLinked = () => spent(tasselliErrorResponse('Authentication.AccountNotLinked', { status: 403, error: { registration, registrationExpiresAt: lapses } }));
  const registered = () => tasselliSuccessResponse(null, { headers: { 'set-cookie': outcome('registered') } });
  for (const cancels of [false, true]) {
    const { op, state, cancel, withContext, completions } = await returned({
      'POST /auth/identity/login/browser/oidc/complete': [notLinked, () => (cancels ? tasselliErrorResponse('Authentication.InvalidProof', { status: 401 }) : spent(signedInAnswer()))],
      'POST /product/register': [registered],
    }, { table });
    const refused = await op('/login/oidc/complete');
    assert.strictEqual(refused.body.code, 'Authentication.AccountNotLinked');
    assert.deepEqual(refused.body.params, { registration, registrationExpiresAt: lapses, provider: 'google' });
    assert.isAtLeast(await withContext((context) => context.pending!.expiresAt), Date.parse(lapses), 'the person has the time the host gives');
    assert.strictEqual((await op('/register', { name: 'Ada' })).status, 200);
    if (cancels) assert.strictEqual((await cancel((await state()).flow)).body.state.status, 'anonymous');
    const answer = await op('/login/oidc/complete');
    assert.deepEqual([answer.status, sentOutcome(completions()[1])], cancels ? [401, undefined] : [200, 'registered']);
  }
});

test('AccountNotLinked reaches the browser with the registration handle', async () => {
  // The backend issues `<base64url guid>.<base64url 32-byte secret>`.
  const handle = 'AAECAwQFBgcICQoLDA0ODw.' + 'h'.repeat(42) + 'g';
  const notLinked = (registration: string) => ({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/oidc/complete': [
      tasselliErrorResponse('Authentication.AccountNotLinked', { status: 403, error: { registration, registrationExpiresAt: '2026-11-23T10:10:00+00:00' } }),
    ],
  });
  const answer = await setup(notLinked(handle)).op('/login/oidc/complete');
  assert.deepEqual([answer.status, answer.body.code, answer.body.source], [403, 'Authentication.AccountNotLinked', 'backend']);
  assert.deepEqual(answer.body.params, { registration: handle, registrationExpiresAt: '2026-11-23T10:10:00+00:00' });
  for (const malformed of ['h'.repeat(43), handle + 'x', handle.replace('.', '!'), 'AAECAwQFBgcICQoLDA0ODw.' + 'h'.repeat(42) + '=']) {
    const refused = await setup(notLinked(malformed)).op('/login/oidc/complete');
    assert.strictEqual(refused.body.code, 'Authentication.AccountNotLinked');
    assert.isUndefined(refused.body.params, malformed);
  }
});

test('AccountNotLinked names the provider also when the host offers no registration and the flow ends', async () => {
  const notLinked = () => spent(tasselliErrorResponse('Authentication.AccountNotLinked', { status: 403 }));
  const { op, state } = await returned({ 'POST /auth/identity/login/browser/oidc/complete': [notLinked] });
  const refused = await op('/login/oidc/complete');
  assert.deepEqual([refused.status, refused.body.code, refused.body.params], [403, 'Authentication.AccountNotLinked', { provider: 'google' }]);
  assert.isUndefined((await state()).flow);

  const app = native({ 'POST /auth/identity/login/browser/oidc/complete': [notLinked] });
  await app.begin();
  await app.complete();
  assert.deepEqual((await app.op('/login/oidc/complete')).body.params, { provider: 'acme' });
});

test('cancel needs an admitted write and drops only the named flow', async () => {
  const { send, ceremonies, csrf, withContext, state } = setup({});
  await state();
  await withContext((context) => {
    context.cookies[`${prefix}client`] = { value: 'bound', path: '/' };
    context.pending = { kind: 'second-factor', continuation: 'c', methods: ['totp'], cancelNonce: 'own-flow', expiresAt: Date.now() + 60_000 };
    context.enrollment = { kind: 'step-up-totp', challengeId: 'x', expiresAt: Date.now() + 60_000 };
    context.flowError = 'Bff.FlowExpired';
  });
  const flow = (await state()).flow;
  const cancel = (origin: string) => send(ceremonies.cancel, {
    method: 'POST',
    headers: { origin, 'x-app-csrf': csrf()!, 'content-type': 'application/json' },
    body: JSON.stringify({ flow }),
  });
  assert.strictEqual((await cancel('https://evil.example')).status, 403);
  const answer = await cancel('https://app.example');
  assert.strictEqual((await answer.json()).state.status, 'anonymous');
  assert.deepEqual(await withContext((context) => [context.pending, context.enrollment?.kind, context.flowError]), [undefined, 'step-up-totp', 'Bff.FlowExpired']);
});

test('sign-out ends the session and rotates the token', async () => {
  const { op, withContext, csrf, calls } = setup({ 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] });
  await withContext(signedIn);
  const before = csrf();
  const answer = await op('/session/sign-out');
  assert.strictEqual(answer.body.state.status, 'anonymous');
  assert.notStrictEqual(answer.body.state.csrf, before);
  assert.deepEqual(await withContext((context) => context.cookies), {});
  assert.deepEqual(calls(), ['POST /auth/session/browser/logout']);
});

function countedStore() {
  const inner = memoryContextStore();
  const log: string[] = [];
  const store = {
    records: inner.records,
    read: (id: string) => (log.push(`read ${id}`), inner.read(id)),
    write: (id: string, sealed: Uint8Array, version: number | null) => (log.push(`write ${id}`), inner.write(id, sealed, version)),
    rotate: (from: string, to: string, sealed: Uint8Array, version: number | null) => (log.push(`rotate ${from} ${to}`), inner.rotate(from, to, sealed, version)),
    remove: (id: string) => (log.push(`remove ${id}`), inner.remove(id)),
  };
  return { store, log, inner };
}

// Another process (a Worker isolate with its own lock) renews the session of the browser `id` names.
async function renewElsewhere(store: ReturnType<typeof memoryContextStore>, id: string) {
  const other = createContextLayer({ config: withGoogle, store });
  await other.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => {
    context.cookies[`${prefix}refresh`] = { value: 'r2', expiresAt: Date.now() + 86_400_000, path: '/' };
  });
}

test('sign-out succeeds and clears the context when another process renews the session while the logout is sent', async () => {
  const { store, inner } = countedStore();
  let old: string | undefined;
  let release!: () => void;
  let late: Promise<unknown> | undefined;
  const { op, withContext, browser, calls } = setup({
    'POST /auth/session/browser/logout': [
      async () => {
        await renewElsewhere(inner, (old = browser()!));
        // A load of the other process opened the record before the sign-out stored and changes it after.
        const opened = new Promise<void>((resolve) => {
          late = createContextLayer({ config: withGoogle, store: inner }).withContext(requestEvent({ cookies: { '__Host-app-context': old! } }), async (context) => {
            resolve();
            await new Promise<void>((done) => (release = done));
            context.cookies[`${prefix}refresh`] = { value: 'r3', expiresAt: Date.now() + 86_400_000, path: '/' };
          }).then(() => undefined, (error: AppError) => error.code);
        });
        await opened;
        return tasselliSessionResponse(null);
      },
    ],
  }, { store });
  await withContext(signedIn);
  const answer = await op('/session/sign-out');
  assert.strictEqual(answer.status, 200);
  assert.strictEqual(answer.body.state.status, 'anonymous');
  assert.deepEqual(calls(), ['POST /auth/session/browser/logout']);
  assert.notStrictEqual(browser(), old);
  assert.isFalse(inner.records.has(await recordName(old!)), 'the old record and the credentials renewed there are removed');
  assert.deepEqual(await withContext((context) => context.cookies), {}, 'the new context holds no backend credentials');
  release();
  assert.strictEqual(await late, 'Bff.ContextConflict', 'a load of the other process cannot store the old id again');
  assert.isFalse(inner.records.has(await recordName(old!)));
});

test('a sign-out whose logout the backend refused keeps the 409 when another process renewed the session, and the retry signs out with its credentials', async () => {
  const { store, inner } = countedStore();
  let old: string | undefined;
  const { op, withContext, browser, requests } = setup({
    'POST /auth/session/browser/logout': [
      async () => (await renewElsewhere(inner, (old = browser()!)), tasselliErrorResponse('Authentication.InvalidSession', { status: 401 })),
      tasselliSessionResponse(null),
    ],
  }, { store });
  await withContext(signedIn);
  const refused = await op('/session/sign-out');
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ContextConflict']);
  assert.strictEqual(browser(), old);
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}refresh`]?.value), 'r2', 'the renewed credentials are kept');
  assert.strictEqual((await op('/session/sign-out')).status, 200);
  assert.include(requests.at(-1)!.headers.get('cookie') ?? '', 'r2', 'the retry sends the renewed credentials');
  assert.isFalse(inner.records.has(await recordName(old!)));
});

test('a sign-out that sends no logout keeps the 409 when another process renewed the session, and the retry signs out with its credentials', async () => {
  const { store: counted, inner } = countedStore();
  let old: string | undefined;
  let armed = false;
  const store = {
    ...counted,
    rotate: async (from: string, to: string, sealed: Uint8Array, version: number | null) => {
      if (armed) (armed = false), await renewElsewhere(inner, (old = browser()!));
      return counted.rotate(from, to, sealed, version);
    },
  };
  const { op, withContext, browser, calls } = setup({ 'POST /auth/session/browser/logout': [tasselliSessionResponse(null)] }, { store: store as typeof inner });
  await withContext((context) => {
    signedIn(context);
    delete context.cookies[`${prefix}refresh`];
  });
  armed = true;
  const refused = await op('/session/sign-out');
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ContextConflict']);
  assert.deepEqual(calls(), [], 'no logout is sent without a refresh credential');
  assert.strictEqual(browser(), old);
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}refresh`]?.value), 'r2', 'the renewed credentials are kept');
  assert.strictEqual((await op('/session/sign-out')).status, 200);
  assert.deepEqual(calls(), ['POST /auth/session/browser/logout']);
  assert.isFalse(inner.records.has(await recordName(old!)));
});

test('revoke-all ends the context when another process renewed the session while it was sent', async () => {
  const { store, inner } = countedStore();
  let old: string | undefined;
  const { op, withContext, browser } = setup({
    'POST /auth/session/browser/revoke-all': [async () => (await renewElsewhere(inner, (old = browser()!)), tasselliSessionResponse(null))],
  }, { store });
  await withContext(signedIn);
  const answer = await op('/session/revoke-all');
  assert.strictEqual(answer.status, 200);
  assert.notStrictEqual(browser(), old);
  assert.isFalse(inner.records.has(await recordName(old!)), 'the old record and the credentials renewed there are removed');
  assert.deepEqual(await withContext((context) => context.cookies), {});
});

test('a login step stores its receipt and request id in one write before the send, and warms the id it rotates to', async () => {
  const { store, log } = countedStore();
  let before: string[] = [];
  let held: unknown;
  const harness = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [
      async () => {
        // The warm read starts beside this call.
        for (let index = 0; log.length < 3 && index < 400; index++) await new Promise((resolve) => setTimeout(resolve, 10));
        before = [...log];
        held = await harness.withContext((context) => [context.receipts?.map((receipt) => receipt.outcome), typeof context.loginStep?.requestId]);
        return signedInAnswer();
      },
    ],
    'GET /auth/identity/state': [stateAnswer()],
  }, { store });
  await harness.state();
  const anonymous = harness.browser()!;
  assert.deepEqual(log, [], 'an anonymous state read of a new browser makes no store call');
  await harness.op('/login/password', { login: 'ada@example.com', password: 'correct horse' });
  const rotated = harness.browser()!;
  assert.notStrictEqual(rotated, anonymous);
  const [from, to] = [await recordName(anonymous), await recordName(rotated)];
  assert.deepEqual(before, [`read ${from}`, `write ${from}`, `read ${to}`], 'one read, one write, the warm read of the next record');
  assert.deepEqual(held, [['unknown'], 'string'], 'the one write held the receipt and the request id');
  assert.include(log, `rotate ${from} ${to}`);
  for (const id of [anonymous, rotated]) assert.isFalse(log.some((line) => line.includes(id)), 'the store never sees the value of the cookie');
});

test('the table is restricted, extended and checked at construction', () => {
  const small = ceremonyTable({ enable: ['/login/password'], entries: { '/profile/name': { kind: 'write', access: 'session', method: 'POST', path: '/profile/name', fields: { name: field.text(64) } } } });
  assert.deepEqual(Object.keys(small.entries), ['/login/password', '/profile/name']);
  assert.deepEqual(small.routes.map((route) => `${route.method} ${route.path.source}`), ['POST ^\\/auth\\/identity\\/login\\/browser\\/password$', 'POST ^\\/profile\\/name$']);
  const full = ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } });
  assert.isTrue(full.routes.some((route) => route.method === 'POST' && route.path.test('/auth/oidc/callback/google') && route.redirect));
  assert.isTrue(full.routes.some((route) => route.method === 'DELETE' && route.path.test('/auth/identity/factors/f-1') && route.bodyless));
  assert.isFalse(full.routes.some((route) => route.path.test('/auth/identity/factors/a/b')));
  assert.strictEqual(Object.keys(tasselliCeremonies).length, 40);

  const bad: [string, () => unknown][] = [
    ['unknown Tasselli ceremony', () => ceremonyTable({ enable: ['/nope'] })],
    ['upper-case operation', () => ceremonyTable({ entries: { '/Bad': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {} } } })],
    ['relative path', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: 'x', fields: {} } } })],
    ['GET write', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'GET', path: '/x', fields: {} } } })],
    ['parameter without pattern', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'DELETE', path: '/x/{id}', fields: { id: field.text(10) } } } })],
    ['DELETE with a body field', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'DELETE', path: '/x/{id}', fields: { id: field.text(10, { pattern: /^a$/ }), note: field.text(10) } } } })],
    ['Kit field', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: { requestId: field.text(10) } } } })],
    ['login without request id', () => ceremonyTable({ entries: { '/x': { kind: 'login', access: 'anonymous', method: 'POST', path: '/x', fields: {} } } })],
    ['anonymous step-up', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, stepUp: 'proof' } } })],
    ['start without a challenge', () => ceremonyTable({ entries: { '/x': { kind: 'start', access: 'session', method: 'POST', path: '/x', fields: {} } } })],
    ['bad provider', () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'Google', path: '/x' }) } })],
    ['bad callback path', () => ceremonyTable({ oidcCallbackPath: '/auth/oidc/callback/{id}' })],
    ['two provider segments', () => ceremonyTable({ oidcCallbackPath: '/auth/{provider}/callback/{provider}' })],
    ['own address as the table callback', () => ceremonyTable({ oidcCallbackPath: ownPath })],
    ['own address as an entry callback', () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'github', path: '/x', callbackPath: ownPath }) } })],
    ['own address as a reauthentication callback', () => ceremonyTable({ entries: providerReauthentication({ provider: 'github', returnPath: '/x', callbackPath: ownPath }) })],
    ['entry callback path off an oidc-begin', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, callbackPath: '/cb' } } })],
    ['relative entry callback path', () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'github', path: '/x', callbackPath: 'auth/external/callback' }) } })],
    [
      'one provider, two callbacks',
      () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'github', path: '/x' }), '/y': oidcBegin({ provider: 'github', path: '/y', callbackPath: '/auth/external/callback' }) } }),
    ],
    [
      'two providers on one {provider} callback',
      () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'a-b', path: '/x', callbackPath: '/cb/{provider}' }), '/y': oidcBegin({ provider: 'b', path: '/y', callbackPath: '/cb/a-{provider}' }) } }),
    ],
    [
      'two fixed callbacks',
      () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'github', path: '/x', callbackPath: '/auth/external/callback' }), '/y': oidcBegin({ provider: 'gitlab', path: '/y', callbackPath: '/auth/other/callback' }) } }),
    ],
    ['test without a session', () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'github', path: '/x', purpose: 'test' }) } })],
    ['test with a prepare', () => ceremonyTable({ entries: { '/x': oidcBegin({ provider: 'github', path: '/x', access: 'session', purpose: 'test', prepare: { path: '/y' } }) } })],
    ['test with a handoff', () => ceremonyTable({ entries: { '/x': { ...oidcBegin({ provider: 'github', path: '/x', access: 'session', purpose: 'test' }), handoff: true } } })],
    ['test off an oidc-begin', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, purpose: 'test' } } })],
    ['refusal on a login', () => ceremonyTable({ entries: { '/x': { kind: 'login', access: 'anonymous', method: 'POST', path: '/x', fields: {}, requestId: 'step', refusal: 'Authentication.InvalidProof' } } })],
    ['refusal that is not a code', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, refusal: 'invalid proof' } } })],
    ['password field named token', () => emailConfirmation({ path: '/x', password: 'token' })],
    ['token pattern that is not a RegExp', () => emailConfirmation({ path: '/x', token: '^a$' as never })],
  ];
  for (const [label, build] of bad) assert.throws(build, TypeError, undefined, label);
});

test('createCeremonies refuses unknown operations and incomplete OIDC configuration', () => {
  const layer = createContextLayer({ config, store: memoryContextStore() });
  const table = ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } });
  const session = createSession({ layer, transport: { config, routes: table.routes } });
  const elevation = createElevation({ session });
  const ceremonies = createCeremonies({ config, session, elevation, table, providers, oidc: { returnPath: '/login/oidc' } });
  assert.throws(() => ceremonies.operation('/nope'), TypeError);
  assert.throws(() => createCeremonies({ config, session, elevation, table, oidc: { returnPath: '/login/oidc' } }), /provider registry/);
  assert.throws(() => createCeremonies({ config, session, elevation, table, providers }), /returnPath/);
  assert.throws(() => createCeremonies({ config, session, elevation, table, providers, oidc: { returnPath: 'https://evil.example/' } }), /returnPath/);
  assert.throws(() => createCeremonies({ config, session, elevation, table, providers: providerRegistry([]), oidc: { returnPath: '/login/oidc' } }), /not registered/);
  assert.throws(() => createCeremonies({ config, session, elevation, table, providers, returnTarget: () => undefined, oidc: { returnPath: '/login/oidc' } }), /returnTarget/);
  assert.throws(() => createCeremonies({ config, session, elevation, clientHeaders: { requestId: 'bad header' } }), /header name/);
  assert.throws(() => createCeremonies({ config, session, elevation, receipts: { max: 0 } }), /receipts/);
});

test('cookieless state reads store nothing; the handed-out token admits a write; a token from before a sign-in is refused', async () => {
  const { ceremonies, store, op, state, setCsrf } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [signedInAnswer()],
    'POST /auth/identity/login/browser/email-link': [tasselliSuccessResponse({}, { status: 202 })],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
  });
  for (let index = 0; index < 10; index++) {
    const answer = await ceremonies.getState(requestEvent());
    assert.strictEqual(answer.status, 200);
  }
  assert.strictEqual(store.records.size, 0, 'a state read writes no record');
  const first = await state();
  assert.strictEqual(store.records.size, 0);
  assert.strictEqual((await op('/login/email-link', { login: 'a@b.c' })).status, 200, 'the token of a browser without a record is admitted');
  assert.strictEqual(store.records.size, 1);
  const login = await op('/login/password', { login: 'a', password: 'p' });
  assert.notStrictEqual(login.body.state.csrf, first.csrf);
  setCsrf(first.csrf);
  const stale = await op('/login/email-link', { login: 'a@b.c' });
  assert.deepEqual([stale.body.code, stale.status], ['Bff.CsrfRejected', 403]);
});

test('receipt and step digests are keyed by a per-context salt that a sign-in renews', async () => {
  const { op, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [new Response(null, { status: 503 }), signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  const raw = JSON.stringify({ login: 'a', password: 'p' });
  await op('/login/password', { login: 'a', password: 'p' });
  const before = await withContext((context) => ({ salt: context.requestSalt, receipt: context.receipts![0]!.digest as string, step: context.loginStep!.key }));
  const plain = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))), (byte) => byte.toString(16).padStart(2, '0')).join('');
  assert.match(before.salt!, /^[A-Za-z0-9_-]{43}$/);
  assert.notInclude([before.receipt, before.step.split(':')[1]], plain, 'not a plain hash of the body');
  await op('/login/password', { login: 'a', password: 'p' });
  const after = await withContext((context) => context.requestSalt);
  assert.notStrictEqual(after, before.salt, 'the sign-in rotated the salt');
});

test('a second-factor passkey keeps its challenge and request id across a 5xx; a refusal spends the challenge', async () => {
  const { op, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['passkey'] }))],
    'POST /auth/identity/login/browser/second-factor/passkey': [tasselliSuccessResponse({ challengeId: 'ch-2', publicKey: { challenge: 'z' }, expiresAt: in5() })],
    'POST /auth/identity/login/browser/second-factor/passkey/complete': [new Response(null, { status: 502 }), tasselliErrorResponse('Authentication.InvalidProof', { status: 400 })],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  const begin = await op('/login/second-factor/passkey');
  assert.deepEqual(begin.body, { state: null, value: { publicKey: { challenge: 'z' }, expiresAt: begin.body.value.expiresAt } });
  assert.deepEqual(await json(requests[2]!), { continuation: 'cont-1' });
  assert.strictEqual((await op('/login/second-factor/passkey/complete', { credential: { id: 'c' } })).status, 502);
  assert.strictEqual((await op('/login/second-factor/passkey/complete', { credential: { id: 'c' } })).status, 400);
  const [first, second] = [await json(requests[3]!), await json(requests[4]!)];
  assert.deepEqual([first.challengeId, first.continuation, second.challengeId], ['ch-2', 'cont-1', 'ch-2']);
  assert.strictEqual(second.requestId, first.requestId, 'Tasselli replays continuation and request id before it checks the challenge');
  assert.isUndefined(await withContext((context) => context.enrollment), 'spent by the refusal');
  assert.strictEqual((await op('/login/second-factor/passkey/complete', { credential: { id: 'c' } })).body.code, 'Bff.FlowExpired', 'an InvalidProof on a repeat also ended the spent login');
});

test('a recovery code and an email link complete a login; a reset request and the policy read reach their routes', async () => {
  const policy = { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0, minimumLengthWithSecondFactor: 8 };
  const { op, requests, send, ceremonies } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-r', methods: ['recovery'] }))],
    'POST /auth/identity/login/browser/second-factor/recovery': [signedInAnswer()],
    'POST /auth/identity/password-reset/browser/request': [tasselliSuccessResponse({}, { status: 202 })],
    'POST /auth/identity/login/browser/email-link/complete': [signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer()],
    'GET /auth/identity/password-policy': [tasselliSuccessResponse(policy)],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  assert.strictEqual((await op('/login/second-factor/recovery', { code: 'abcd-efgh' })).body.value.status, 'signedIn');
  const recovery = await json(requests[2]!);
  assert.deepEqual([recovery.continuation, recovery.code], ['cont-r', 'abcd-efgh']);
  assert.strictEqual((await op('/password-reset/request', { login: 'a@b.c' })).status, 200);
  assert.deepEqual(await json(requests[4]!), { login: 'a@b.c' });
  const link = await op('/login/email-link/complete', { token: canonicalToken, persistent: false });
  assert.strictEqual(link.body.value.status, 'signedIn');
  const sent = await json(requests.find((request) => request.url.endsWith('/email-link/complete'))!);
  assert.deepEqual([sent.token, sent.persistent], [canonicalToken, false]);
  assert.match(sent.requestId, /^[A-Za-z0-9_-]{43}$/);
  const read = await (await send(ceremonies.operation('/password-policy'), {})).json();
  assert.deepEqual(read.value, policy);
});

test('a login provider is removed with a held proof in the header', async () => {
  const { op, withContext, requests } = setup({ 'DELETE /auth/identity/login-providers/google': [new Response(null, { status: 204 })], 'GET /auth/identity/state': [stateAnswer()] });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-lp', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  assert.strictEqual((await op('/login-providers/remove', { providerId: 'google' }, { method: 'DELETE' })).status, 200);
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-lp');
});

test('renaming a factor sends its name in a PATCH, without the held proof', async () => {
  const { op, withContext, requests, calls } = setup({ 'PATCH /auth/identity/factors/f-1': [new Response(null, { status: 204 })] });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-rn', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  assert.strictEqual((await op('/factors/rename', { factorId: 'f-1', name: 'x'.repeat(81) })).body.code, 'Bff.InvalidInput');
  assert.deepEqual(calls(), []);
  assert.strictEqual((await op('/factors/rename', { factorId: 'f-1', name: 'Work phone' })).status, 200);
  const sent = requests.find((request) => request.method === 'PATCH')!;
  assert.isNull(sent.headers.get('x-tasselli-step-up'));
  assert.deepEqual(await sent.clone().json(), { name: 'Work phone' });
  assert.strictEqual(await withContext((context) => context.stepUp?.token), 'proof-rn');
});

test('a DELETE operation goes through the same admission', async () => {
  const { op, calls } = setup({});
  const remove = (body: unknown, options: Parameters<typeof op>[2]) => op('/factors/remove', body, { method: 'DELETE', ...options });
  assert.strictEqual((await remove({ factorId: 'f' }, { headers: { 'content-type': 'text/plain' } })).body.code, 'Bff.JsonRequired');
  assert.strictEqual((await remove({ factorId: 'f', extra: 1 }, {})).body.code, 'Bff.InvalidInput');
  assert.strictEqual((await remove({ factorId: 'f' }, { requestId: 'bad' })).body.code, 'Bff.InvalidRequestId');
  assert.strictEqual((await remove({ factorId: 'f' }, { headers: { origin: 'https://evil.example' } })).body.code, 'Bff.CsrfRejected');
  assert.deepEqual(calls(), []);
});

test('revoke-others replays while signed in; revoke-all ends the session and its replay answers 401', async () => {
  const { op, withContext, calls } = setup({
    'POST /auth/session/browser/revoke-others': [tasselliSessionResponse(null)],
    'POST /auth/session/browser/revoke-all': [tasselliSessionResponse(null)],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
  });
  await withContext(signedIn);
  const others = await op('/session/revoke-others', {}, { requestId: 'browser-request-0011' });
  assert.strictEqual(others.body.state.status, 'authenticated');
  const replay = await op('/session/revoke-others', {}, { requestId: 'browser-request-0011' });
  assert.strictEqual(replay.status, 200);
  const all = await op('/session/revoke-all', {}, { requestId: 'browser-request-0012' });
  assert.strictEqual(all.body.state.status, 'anonymous');
  const again = await op('/session/revoke-all', {}, { requestId: 'browser-request-0012' });
  assert.deepEqual([again.body.code, again.status], ['Bff.SignInRequired', 401], 'not the stored answer');
  assert.deepEqual(calls(), ['POST /auth/session/browser/revoke-others', 'GET /auth/identity/state', 'GET /auth/identity/state', 'POST /auth/session/browser/revoke-all']);
});

const currentSession = '8f0c1e2a-0000-4000-8000-000000000001';
const otherSession = '3d2c1b0a-9f8e-4d7c-8b6a-5f4e3d2c1b0a';
const listed = (id: string, current: boolean, extra: Record<string, unknown> = {}) => ({
  id,
  profile: 'browser',
  clientId: 'browser',
  createdAt: '2026-12-01T09:00:00+00:00',
  lastRefreshedAt: '2026-12-01T09:40:00+00:00',
  absoluteExpiresAt: '2026-12-31T09:00:00+00:00',
  refreshExpiresAt: '2026-12-15T09:40:00+00:00',
  persistent: true,
  current,
  impersonation: false,
  loginInformation: { userAgent: 'Mozilla/5.0 <b>x</b>', deviceName: null, clientVersion: null },
  ...extra,
});

test('the session list reads the live sessions as a typed value, and a host without the route answers 404', async () => {
  const { send, ceremonies, withContext, calls } = setup({
    'GET /auth/session/browser/sessions': [
      Response.json({ sessions: [listed(currentSession, true), listed(otherSession, false, { impersonation: true, loginInformation: null, staff: 'never passed' })] }),
      new Response(null, { status: 404 }),
    ],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await withContext(signedIn);
  const read = await send(ceremonies.operation('/sessions'), { url: 'https://app.example/api/sessions' });
  assert.strictEqual(read.status, 200);
  const body = await read.json();
  assert.strictEqual(body.state.status, 'authenticated');
  assert.deepEqual(body.value.sessions.map((entry: { id: string; current: boolean; impersonation: boolean }) => [entry.id, entry.current, entry.impersonation]), [
    [currentSession, true, false],
    [otherSession, false, true],
  ]);
  assert.notProperty(body.value.sessions[1], 'staff', 'only the listed members reach the browser');
  assert.strictEqual(body.value.sessions[0].loginInformation.userAgent, 'Mozilla/5.0 <b>x</b>', 'display text passes as text');
  const missing = await send(ceremonies.operation('/sessions'), { url: 'https://app.example/api/sessions' });
  assert.deepEqual([missing.status, (await missing.json()).source], [404, 'backend']);
  assert.deepEqual(calls(), ['GET /auth/session/browser/sessions', 'GET /auth/identity/state', 'GET /auth/session/browser/sessions']);
});

test('a malformed session list answers 502 and never reaches the browser', async () => {
  const bad = [
    { sessions: [listed('NOT-A-GUID', true)] },
    { sessions: [listed(currentSession, true), listed(otherSession, true)] },
    { sessions: [listed(currentSession, true), listed(currentSession, false)] },
    { sessions: [listed(currentSession, true, { createdAt: 'yesterday' })] },
    { sessions: [listed(currentSession, true, { current: 'yes' })] },
    { sessions: [listed(currentSession, true, { loginInformation: { userAgent: 7 } })] },
    { sessions: Array.from({ length: 101 }, (_, index) => listed(`3d2c1b0a-9f8e-4d7c-8b6a-${String(index).padStart(12, '0')}`, false)) },
    [listed(currentSession, true)],
  ];
  const { send, ceremonies, withContext } = setup({ 'GET /auth/session/browser/sessions': bad.map((value) => Response.json(value)) });
  await withContext(signedIn);
  for (const [index] of bad.entries()) {
    const answer = await send(ceremonies.operation('/sessions'), { url: 'https://app.example/api/sessions' });
    assert.deepEqual([answer.status, (await answer.json()).code], [502, 'Bff.InvalidBackendResponse'], `case ${index}`);
  }
});

test('login information that Tasselli would not store reads as absent instead of refusing the list', async () => {
  const { parseSessionList } = await import('./session.ts');
  const parsed = parseSessionList({
    sessions: [listed(currentSession, true, { loginInformation: { userAgent: 'u'.repeat(513), deviceName: 'line\nbreak', clientVersion: '   ' } }), listed(otherSession, false, { loginInformation: { userAgent: 'u'.repeat(512), deviceName: '\u202eevil', clientVersion: '1.2' } })],
  });
  assert.deepEqual(parsed.sessions[0]!.loginInformation, { userAgent: null, deviceName: null, clientVersion: null });
  assert.deepEqual(parsed.sessions[1]!.loginInformation, { userAgent: 'u'.repeat(512), deviceName: '\u202eevil', clientVersion: '1.2' });
});

test('revoking another session needs a step-up and sends a held proof once in the header', async () => {
  const { op, withContext, calls, requests } = setup({
    'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
    [`POST /auth/session/browser/revoke/${otherSession}`]: [tasselliSessionErrorResponse('Authentication.StepUpRequired'), tasselliSessionResponse(null)],
  });
  await withContext(signedIn);
  const refused = await op('/session/revoke', { sessionId: otherSession });
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired']);
  await withContext((context) => void (context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') }));
  const done = await op('/session/revoke', { sessionId: otherSession });
  assert.strictEqual(done.status, 200, JSON.stringify(done.body));
  assert.strictEqual(done.body.state.status, 'authenticated', 'this session stays signed in');
  const revokes = requests.filter((request) => new URL(request.url).pathname.includes('/revoke/'));
  assert.deepEqual(revokes.map((request) => request.headers.get('x-tasselli-step-up')), [null, 'proof-1']);
  assert.deepEqual(calls().filter((line) => line.startsWith('POST')), [`POST /auth/session/browser/revoke/${otherSession}`, `POST /auth/session/browser/revoke/${otherSession}`]);
});

test('revoking the current session signs out through logout, with no step-up', async () => {
  const { op, withContext, calls } = setup({
    'GET /auth/identity/state': [stateAnswer()],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null)],
  });
  await withContext(signedIn);
  const answer = await op('/session/revoke', { sessionId: currentSession });
  assert.strictEqual(answer.status, 200, JSON.stringify(answer.body));
  assert.strictEqual(answer.body.state.status, 'anonymous');
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/session/browser/logout']);
  assert.deepEqual(await withContext((context) => Object.keys(context.cookies)), [], 'the backend session is forgotten');
});

test('a session id that is not a lowercase guid is refused before anything is read or sent', async () => {
  const { op, withContext, calls } = setup({});
  await withContext(signedIn);
  for (const sessionId of [currentSession.toUpperCase(), '../revoke-all', '', 7]) {
    const answer = await op('/session/revoke', { sessionId });
    assert.deepEqual([answer.status, answer.body.code], [400, 'Bff.InvalidInput'], String(sessionId));
  }
  assert.deepEqual(calls(), []);
});

test('a revoke-session entry keeps its one sessionId field', () => {
  const base = tasselliCeremonies['/session/revoke']!;
  assert.throws(() => ceremonyTable({ entries: { '/session/revoke': { ...base, fields: {} } } }), TypeError, /one required sessionId/);
  assert.throws(() => ceremonyTable({ entries: { '/session/revoke': { ...base, fields: { sessionId: field.text(36) } } } }), TypeError, /one required sessionId/);
  assert.throws(() => ceremonyTable({ entries: { '/session/revoke': { ...base, path: '/x' } } }), TypeError, /one required sessionId/);
});

test('an OIDC begin for a signed-in person sends a held proof in the header', async () => {
  const table = ceremonyTable({ enable: [], entries: { '/oidc/google/link': oidcBegin({ provider: 'google', path: '/auth/oidc/google/link', access: 'session', stepUp: 'proof' }) } });
  const { op, withContext, requests, send, ceremonies } = setup({ 'POST /auth/oidc/google/link': [Response.json({ authorizationUrl: authorizeUrl })] }, { table });
  await withContext((context) => {
    signedIn(context);
    context.pending = { kind: 'second-factor', continuation: 'kept', methods: ['totp'], expiresAt: Date.now() + 60_000 };
    context.stepUp = { token: 'proof-link', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  const begin = await op('/oidc/google/link');
  assert.deepEqual(begin.body, { state: null, value: { navigate: '/api/oidc/navigate' } });
  assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-link');
  assert.strictEqual((await send(ceremonies.navigate, {})).headers.get('location'), authorizeUrl);
});

test('navigate after cancel goes to the return page', async () => {
  const { op, send, ceremonies, csrf, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
  });
  await op('/oidc/google/begin');
  const flow = (await state()).flow;
  await send(ceremonies.cancel, { method: 'POST', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow }) });
  const after = await send(ceremonies.navigate, {});
  assert.deepEqual([after.status, after.headers.get('location')], [303, '/login/oidc']);
});

test('a refused or forged OIDC callback keeps the flow, and a rejected form_post is never sent twice', async () => {
  const { op, send, ceremonies, state, withContext, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })],
    'GET /auth/oidc/callback/google': [tasselliErrorResponse('Oidc.InvalidState', { status: 400 }), new Response(null, { status: 302, headers: { location: '/login/oidc' } })],
    'POST /auth/oidc/callback/google': [tasselliSessionResponse({ code: 'Authentication.CsrfRejected' }, { status: 403 }), tasselliSessionResponse({ code: 'Authentication.ClientRejected' }, { status: 403 })],
  });
  await op('/oidc/google/begin');
  const callback = (init = {}) => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=x&state=y', ...init });
  await callback();
  assert.strictEqual((await state()).flowError, 'Oidc.InvalidState');
  assert.strictEqual(await withContext((context) => context.pending?.kind), 'oidc', 'a forged callback does not end the flow');
  const form = { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://accounts.google.com' }, body: 'code=c&state=s' };
  await callback(form);
  await callback(form);
  assert.strictEqual(calls().filter((call) => call === 'POST /auth/oidc/callback/google').length, 2, 'one send per callback, no rebind and resend');
  assert.strictEqual(calls().filter((call) => call === 'GET /auth/session/browser/context').length, 1, 'no rebind either');
  await callback();
  assert.isUndefined((await state()).flowError, 'the real callback clears it');
  assert.isUndefined(await withContext((context) => context.pending));
});

// Tasselli 0.33's provider reauthentication: Tasselli's begin, the provider's callback, then the proof write.
const reauthTable = () => ceremonyTable({ entries: { ...providerReauthentication({ provider: 'google', returnPath: '/settings/security' }) } });
const handoffCookie = () => tasselliCookie(`${prefix}reauthentication`, 'sealed-handoff', { maxAge: 300 });
const reauthBegin = () => withCookies({ authorizationUrl: authorizeUrl }, [tasselliCookie('.AspNetCore.Correlation.r1', 'c', { sameSite: 'None' })]);
const reauthBack = () => new Response(null, { status: 302, headers: { location: '/settings/security', 'set-cookie': handoffCookie() } });
const providerProof = () => withCookies({ proof: 'provider-proof-1', assurance: 'primary', expiresAt: in5() }, [tasselliCookieDeletion(`${prefix}reauthentication`)]);
const reauthCallback = (send: (handler: any, init: any) => Promise<Response>, ceremonies: { oidcCallback(provider?: string): any }) =>
  send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=s' });

test('a provider reauthentication sends its return page, comes back, and its proof is held and never reaches the browser', async () => {
  const { op, send, ceremonies, state, withContext, requests, calls } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin()],
      'GET /auth/oidc/callback/google': [reauthBack()],
      'POST /auth/identity/reauthentication/external/complete': [providerProof()],
      'POST /auth/identity/factors/totp/enrollment': [tasselliSuccessResponse({ challengeId: 'ch-t', sharedSecret: 'S', provisioningUri: 'otpauth://totp/x', expiresAt: in5() })],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer()],
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  const begin = await op(providerReauthenticationOperation('google'));
  assert.deepEqual(begin.body, { state: null, value: { navigate: '/api/oidc/navigate' } });
  assert.deepEqual(await json(requests[0]!), { returnPath: '/settings/security' });
  assert.strictEqual(requests[0]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.strictEqual((await send(ceremonies.navigate, {})).headers.get('location'), authorizeUrl);
  const back = await reauthCallback(send, ceremonies);
  assert.deepEqual([back.status, back.headers.get('location')], [303, '/settings/security']);
  assert.deepEqual(await withContext((context) => [context.cookies[`${prefix}reauthentication`]?.value, context.cookies['.AspNetCore.Correlation.r1']]), ['sealed-handoff', undefined], 'the begin cookies leave with the provider leg');
  const shown = await state();
  assert.deepEqual(shown.oidc, { provider: 'google', purpose: 'reauthenticate', outcome: 'completed' });
  assert.notProperty(shown, 'flowError');
  await reauthCallback(send, ceremonies);
  assert.strictEqual(calls().filter((call) => call === 'GET /auth/oidc/callback/google').length, 1, 'a replayed callback reaches no backend');

  const complete = await op('/reauthentication/external/complete');
  assert.strictEqual(complete.status, 200);
  assert.notInclude(JSON.stringify(complete.body), 'provider-proof-1');
  assert.notProperty(complete.body, 'value');
  const sent = requests.find((request) => request.url.endsWith('/reauthentication/external/complete'))!;
  assert.include(sent.headers.get('cookie')!, `${prefix}reauthentication=sealed-handoff`);
  assert.deepEqual(await json(sent), {});
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.cookies[`${prefix}reauthentication`], context.pending]), ['provider-proof-1', undefined, undefined]);
  for (const answer of [complete, begin]) assert.notInclude(answer.response.headers.get('set-cookie') ?? '', 'reauthentication');

  const replay = await op('/reauthentication/external/complete');
  assert.deepEqual([replay.body.code, replay.status], ['Bff.FlowExpired', 409]);
  const enrol = await op('/factors/totp/enrollment', { name: 'Phone' });
  assert.strictEqual(enrol.status, 200);
  assert.strictEqual(requests.at(-1)!.headers.get('x-tasselli-step-up'), 'provider-proof-1', 'the enrollment begin carries the provider proof');
  assert.strictEqual(calls().filter((call) => call.endsWith('/reauthentication/external/complete')).length, 1, 'the replay sent nothing');
});

test('a provider reauthentication completed for an account change sends the purpose and holds its proof for the change', async () => {
  const { op, send, ceremonies, state, withContext, requests } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin()],
      'GET /auth/oidc/callback/google': [reauthBack()],
      'POST /auth/identity/reauthentication/external/complete': [providerProof()],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  await op(providerReauthenticationOperation('google'));
  await send(ceremonies.navigate, {});
  await reauthCallback(send, ceremonies);
  await state();
  const complete = await op('/reauthentication/external/complete', { purpose: 'accountChange' });
  assert.strictEqual(complete.status, 200);
  const sent = requests.find((request) => request.url.endsWith('/reauthentication/external/complete'))!;
  assert.deepEqual(await json(sent), { purpose: 'accountChange' });
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.stepUp?.purpose]), ['provider-proof-1', 'accountChange']);
  assert.strictEqual((await state()).stepUpProof?.purpose, 'accountChange');
});

test('a provider reauthentication the backend refuses at the callback reports rejected, never a flowError, and its proof write sends nothing', async () => {
  const { op, send, ceremonies, state, withContext, calls } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin()],
      'GET /auth/oidc/callback/google': [tasselliErrorResponse('Authentication.ReauthenticationRejected', { status: 403 })],
      'GET /auth/identity/state': [stateAnswer()],
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  await op(providerReauthenticationOperation('google'));
  const back = await reauthCallback(send, ceremonies);
  assert.strictEqual(back.headers.get('location'), '/settings/security');
  const shown = await state();
  assert.deepEqual(shown.oidc, { provider: 'google', purpose: 'reauthenticate', outcome: 'rejected', code: 'Authentication.ReauthenticationRejected' });
  assert.notProperty(shown, 'flowError');
  const complete = await op('/reauthentication/external/complete');
  assert.deepEqual([complete.body.code, complete.status], ['Bff.FlowExpired', 409]);
  assert.isUndefined(await withContext((context) => context.stepUp));
  assert.notInclude(calls(), 'POST /auth/identity/reauthentication/external/complete');
});

test('a provider reauthentication handoff lapses after 5 minutes and belongs to the binding it came back to', async () => {
  const { op, send, ceremonies, withContext, calls } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin(), reauthBegin(), reauthBegin()],
      'GET /auth/oidc/callback/google': [reauthBack(), reauthBack(), reauthBack()],
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  await op(providerReauthenticationOperation('google'));
  await reauthCallback(send, ceremonies);
  const lifetime = await withContext((context) => context.pending!.expiresAt - Date.now());
  assert.isAbove(lifetime, 4 * 60_000);
  assert.isAtMost(lifetime, 5 * 60_000);
  await withContext((context) => void (context.pending!.expiresAt = Date.now() - 1));
  const lapsed = await op('/reauthentication/external/complete');
  assert.deepEqual([lapsed.body.code, lapsed.status], ['Bff.FlowExpired', 409]);

  await op(providerReauthenticationOperation('google'));
  await reauthCallback(send, ceremonies);
  await withContext((context) => void (context.bindingId = 'another-binding'));
  const moved = await op('/reauthentication/external/complete');
  assert.deepEqual([moved.body.code, moved.status], ['Bff.BindingChanged', 409]);
  assert.isUndefined(await withContext((context) => context.pending), 'the flow ends with it');

  // The binding is the begin's: one changed before the callback is refused as well.
  await op(providerReauthenticationOperation('google'));
  await withContext((context) => void (context.bindingId = 'a-third-binding'));
  await reauthCallback(send, ceremonies);
  const early = await op('/reauthentication/external/complete');
  assert.deepEqual([early.body.code, early.status], ['Bff.BindingChanged', 409]);
  assert.notInclude(calls(), 'POST /auth/identity/reauthentication/external/complete');
});

test('a host before Tasselli 0.33 answers the begin with its 404 and holds no flow; the proof write sends nothing', async () => {
  const { op, withContext, calls } = setup(
    { 'POST /auth/identity/reauthentication/external/google/begin': [new Response(null, { status: 404 })] },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  const begin = await op(providerReauthenticationOperation('google'));
  assert.strictEqual(begin.status, 404);
  assert.isUndefined(await withContext((context) => context.pending));
  const complete = await op('/reauthentication/external/complete');
  assert.deepEqual([complete.body.code, complete.status], ['Bff.FlowExpired', 409]);
  assert.deepEqual(calls(), ['POST /auth/identity/reauthentication/external/google/begin']);
});

test('a provider reauthentication entry is checked at construction', () => {
  const entries = providerReauthentication({ provider: 'google', returnPath: '/settings/security' });
  assert.deepEqual(Object.keys(entries), ['/reauthentication/external/google/begin']);
  assert.strictEqual(entries['/reauthentication/external/google/begin']!.path, '/auth/identity/reauthentication/external/google/begin');
  assert.isTrue(tasselliCeremonies['/reauthentication/external/complete']!.handoff);
  const complete = tasselliCeremonies['/reauthentication/external/complete']!;
  const begin = entries['/reauthentication/external/google/begin']!;
  const bad: CeremonyEntry[] = [
    { ...complete, proof: false },
    { ...complete, access: 'anonymous' },
    { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, handoff: true },
    { ...begin, purpose: 'link' },
    { ...begin, stepUp: 'proof' },
    { ...begin, prepare: { path: '/prepare' } },
  ];
  for (const value of bad) assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': value } }), /handoff/);
  assert.throws(() => ceremonyTable({ enable: [], entries: providerReauthentication({ provider: 'Not An Id', returnPath: '/settings/security' }) }), TypeError);
  assert.throws(() => ceremonyTable({ enable: [], entries: providerReauthentication({ provider: 'google', returnPath: 'https://evil.example/' }) }), /returnPath/);
});

test('a provider reauthentication returns to the page the browser names, query included, held server-side', async () => {
  const page = '/orders/42/edit?tab=billing&from=%2Bhome';
  const { op, send, ceremonies, withContext, requests } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin()],
      'GET /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: page, 'set-cookie': handoffCookie() } })],
      'POST /auth/identity/reauthentication/external/complete': [providerProof()],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer()],
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  const begin = await op(providerReauthenticationOperation('google'), { returnPath: page });
  assert.strictEqual(begin.status, 200);
  assert.deepEqual(await json(requests[0]!), { returnPath: page }, 'Tasselli checks and binds the same page');
  assert.strictEqual(await withContext((context) => context.pending?.returnPath), page);
  await send(ceremonies.navigate, {});
  const back = await reauthCallback(send, ceremonies);
  assert.deepEqual([back.status, back.headers.get('location')], [303, page]);
  const complete = await op('/reauthentication/external/complete');
  assert.strictEqual(complete.status, 200);
});

test('a provider reauthentication refuses a return page that could leave the site and sends nothing', async () => {
  const refused = [
    'https://evil.example/',
    '//evil.example/',
    '/\\evil.example/',
    '/a\\b',
    '/settings?next=//evil.example',
    '/settings?next=%2F%2Fevil.example',
    '/settings?next=%2f',
    '/settings?next=%5C',
    '/settings?next=%5c',
    '/settings?next=%25',
    '/settings?next=%0d%0aSet-Cookie:x',
    '/settings?next=%7F',
    '/settings?next=%',
    '/settings?next=%zz',
    '/%2F/evil.example',
    '/settings#x',
    '/settings?next=<b>',
    '/settings?next=a b',
    '/settings?next=caf\u00e9',
    '/settings?next=\u0000',
    'javascript:alert(1)',
    'settings',
    `/settings?next=${'a'.repeat(512)}`,
    // The longest page it reads, refused at its last character in one pass.
    `/${'a'.repeat(510)}"`,
    `/${'a/'.repeat(250)}x?next="`,
  ];
  const { op, withContext, calls } = setup({}, { table: reauthTable() });
  await withContext(signedIn);
  for (const returnPath of refused) {
    const begin = await op(providerReauthenticationOperation('google'), { returnPath });
    assert.deepEqual([begin.status, begin.body.code], [400, 'Bff.InvalidInput'], returnPath);
  }
  const typed = await op(providerReauthenticationOperation('google'), { returnPath: 42 });
  assert.strictEqual(typed.status, 400);
  assert.deepEqual(calls(), []);
  assert.isUndefined(await withContext((context) => context.pending));
});

test('a requested return page the product returnTarget refuses falls back to the entry page, as before 0.4.3', async () => {
  const { op, withContext, requests } = setup(
    { 'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin()] },
    { table: reauthTable(), returnTarget: (view) => (view.startsWith('/settings') || view === '/login/oidc' ? view : undefined) },
  );
  await withContext(signedIn);
  const begin = await op(providerReauthenticationOperation('google'), { returnPath: '/admin?x=1' });
  assert.strictEqual(begin.status, 200);
  assert.deepEqual(await Promise.all(requests.map(json)), [{ returnPath: '/settings/security' }]);
  assert.strictEqual(await withContext((context) => context.pending?.returnPath), '/settings/security');
});

test('a host before Tasselli 0.33.1 that refuses the query gets the path alone, and the browser still comes back to the whole page', async () => {
  const page = '/orders/42?tab=billing';
  const { op, send, ceremonies, withContext, requests } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [tasselliErrorResponse('Authentication.InvalidInput', { status: 400 }), reauthBegin()],
      'GET /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: '/orders/42', 'set-cookie': handoffCookie() } })],
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  const begin = await op(providerReauthenticationOperation('google'), { returnPath: page });
  assert.strictEqual(begin.status, 200);
  assert.deepEqual(await Promise.all(requests.map(json)), [{ returnPath: page }, { returnPath: '/orders/42' }]);
  await send(ceremonies.navigate, {});
  const back = await reauthCallback(send, ceremonies);
  assert.strictEqual(back.headers.get('location'), page);
});

test('a refused return page without a query is not sent again', async () => {
  const { op, calls, withContext } = setup(
    { 'POST /auth/identity/reauthentication/external/google/begin': [tasselliErrorResponse('Authentication.InvalidInput', { status: 400 })] },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  const begin = await op(providerReauthenticationOperation('google'), { returnPath: '/settings/other' });
  assert.deepEqual([begin.status, begin.body.code], [400, 'Authentication.InvalidInput']);
  assert.strictEqual(calls().length, 1);
});

test('the state says until when the held step-up proof may be sent, and only while it is unused and under its binding', async () => {
  const { op, send, ceremonies, state, withContext } = setup(
    {
      'POST /auth/identity/reauthentication/external/google/begin': [reauthBegin()],
      'GET /auth/oidc/callback/google': [reauthBack()],
      'POST /auth/identity/reauthentication/external/complete': [providerProof()],
      'GET /auth/identity/state': Array.from({ length: 8 }, () => stateAnswer()),
    },
    { table: reauthTable() },
  );
  await withContext(signedIn);
  assert.notProperty(await state(), 'stepUpProof');
  await op(providerReauthenticationOperation('google'));
  await send(ceremonies.navigate, {});
  await reauthCallback(send, ceremonies);
  await op('/reauthentication/external/complete');
  const held = await withContext((context) => ({ ...context.stepUp! }));
  assert.deepEqual((await state()).stepUpProof, { expiresAt: new Date(held.expiresAt).toISOString() });
  const hold = (change: Partial<typeof held>) => withContext((context) => void (context.stepUp = { ...held, ...change }));
  await hold({ used: true });
  assert.notProperty(await state(), 'stepUpProof', 'a spent proof');
  await hold({ expiresAt: Date.now() - 1 });
  assert.notProperty(await state(), 'stepUpProof', 'an expired proof');
  await hold({ binding: 'another-binding' });
  assert.notProperty(await state(), 'stepUpProof', 'a proof of another binding');
  await hold({});
  assert.property(await state(), 'stepUpProof');
});

test('a provider reauthentication entry may name a return page with a query', () => {
  assert.doesNotThrow(() => ceremonyTable({ enable: [], entries: providerReauthentication({ provider: 'google', returnPath: '/settings?tab=security' }) }));
  assert.throws(() => ceremonyTable({ enable: [], entries: providerReauthentication({ provider: 'google', returnPath: '/settings?next=//evil.example' }) }), /returnPath/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin', returnPath: '/login?x=1' }) } }), /returnPath/);
});

test('a realistic attestation fits the credential limit; a larger body does not', async () => {
  const { op, withContext } = setup({
    'POST /auth/identity/factors/passkeys/enrollment/complete': [tasselliSuccessResponse({ signInAgainForMfa: false })],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await withContext((context) => {
    signedIn(context);
    context.enrollment = { kind: 'passkey-enrollment', challengeId: 'ch', expiresAt: Date.now() + 60_000 };
  });
  // A packed attestation with a two-certificate x5c chain and every transport, base64url: about 5 KB.
  const attestation = {
    id: 'A'.repeat(86),
    rawId: 'A'.repeat(86),
    type: 'public-key',
    authenticatorAttachment: 'cross-platform',
    clientExtensionResults: { credProps: { rk: true } },
    response: {
      clientDataJSON: 'e'.repeat(320),
      attestationObject: 'o'.repeat(4400),
      transports: ['usb', 'nfc', 'ble', 'hybrid', 'internal', 'smart-card'],
      publicKeyAlgorithm: -7,
      publicKey: 'p'.repeat(120),
      authenticatorData: 'd'.repeat(260),
    },
  };
  assert.strictEqual((await op('/factors/passkeys/enrollment/complete', { credential: attestation, name: 'Key' })).status, 200);
  const large = { ...attestation, response: { ...attestation.response, attestationObject: 'o'.repeat(17_000) } };
  assert.strictEqual((await op('/factors/passkeys/enrollment/complete', { credential: large, name: 'Key' })).body.code, 'Bff.InvalidInput');
});

test('a repeated second factor refused with InvalidProof ends the spent login; a first wrong code keeps it', async () => {
  const { op, withContext, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['totp'] }))],
    'POST /auth/identity/login/browser/second-factor/totp': [
      tasselliErrorResponse('Authentication.InvalidProof', { status: 400 }),
      new Response(null, { status: 502 }),
      tasselliErrorResponse('Authentication.InvalidProof', { status: 400 }),
    ],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  assert.strictEqual((await op('/login/second-factor/totp', { code: '111111' })).status, 400);
  assert.strictEqual((await state()).status, 'second-factor-required', 'a wrong code may be tried again');
  assert.strictEqual((await op('/login/second-factor/totp', { code: '222222' })).status, 502);
  // The answer was lost and the repeat comes after Tasselli's replay window: the continuation is spent.
  assert.strictEqual((await op('/login/second-factor/totp', { code: '222222' })).body.code, 'Authentication.InvalidProof');
  const after = await state();
  assert.deepEqual([after.status, after.flowError], ['anonymous', 'Authentication.InvalidProof']);
  assert.isUndefined(await withContext((context) => context.pending));
});

test('a second factor the access policy denied after verifying it spends the login; an unavailable policy keeps it', async () => {
  const { op, state, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['totp'] })), tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-2', methods: ['totp'] }))],
    'POST /auth/identity/login/browser/second-factor/totp': [tasselliErrorResponse('Authentication.AccessPolicyUnavailable', { status: 503 }), tasselliErrorResponse('Authentication.AccessDenied', { status: 403 })],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  const unavailable = await op('/login/second-factor/totp', { code: '111111' });
  assert.deepEqual([unavailable.status, unavailable.body.code], [503, 'Authentication.AccessPolicyUnavailable']);
  assert.strictEqual((await state()).status, 'second-factor-required', 'nothing was spent');
  const denied = await op('/login/second-factor/totp', { code: '222222' });
  assert.deepEqual([denied.status, denied.body.code], [403, 'Authentication.AccessDenied']);
  assert.strictEqual((await state()).status, 'anonymous');
  assert.isUndefined(await withContext((context) => context.pending));
  assert.strictEqual((await op('/login/second-factor/totp', { code: '222222' })).body.code, 'Bff.FlowExpired', 'the spent continuation is never sent again');
});

test('a passkey assertion the access policy denied spends the login', async () => {
  const { op, state, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['passkey'] }))],
    'POST /auth/identity/login/browser/second-factor/passkey': [tasselliSuccessResponse({ challengeId: 'ch-2', publicKey: { challenge: 'z' }, expiresAt: in5() })],
    'POST /auth/identity/login/browser/second-factor/passkey/complete': [tasselliErrorResponse('Authentication.AccessDenied', { status: 403 })],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  await op('/login/second-factor/passkey');
  const denied = await op('/login/second-factor/passkey/complete', { credential: { id: 'c' } });
  assert.deepEqual([denied.status, denied.body.code], [403, 'Authentication.AccessDenied']);
  assert.strictEqual((await state()).status, 'anonymous');
  assert.isUndefined(await withContext((context) => context.pending));
});

const secondFactorLogin = (continuation: string, methods: string[]) => tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation, methods }));

test('an edited code after a lost answer goes out under the held backend id, so the backend replays the first outcome', async () => {
  const { op, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [secondFactorLogin('cont-1', ['totp'])],
    'POST /auth/identity/login/browser/second-factor/totp': [new Response(null, { status: 502 }), tasselliErrorResponse('Authentication.Conflict', { status: 409 }), signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  assert.strictEqual((await op('/login/second-factor/totp', { code: '111111' })).status, 502);
  assert.strictEqual((await op('/login/second-factor/totp', { code: '222222' })).body.code, 'Authentication.Conflict', 'a new browser request with an edited code');
  assert.strictEqual((await op('/login/second-factor/totp', { code: '333333' })).body.state.status, 'authenticated');
  const sent = await Promise.all(requests.filter((request) => request.url.endsWith('/second-factor/totp')).map((request) => json(request)));
  assert.deepEqual(sent.map((body) => body.code), ['111111', '222222', '333333']);
  assert.strictEqual(sent[1].requestId, sent[0].requestId, 'held across the lost answer');
  assert.strictEqual(sent[2].requestId, sent[0].requestId, 'and across 409 Conflict');
});

test('an edited wrong code is a new attempt: its refusal keeps the pending login and the next attempt gets a new id', async () => {
  const { op, requests, state, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [secondFactorLogin('cont-1', ['totp'])],
    'POST /auth/identity/login/browser/second-factor/totp': [new Response(null, { status: 502 }), tasselliErrorResponse('Authentication.InvalidProof', { status: 400 }), new Response(null, { status: 503 })],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  assert.strictEqual((await op('/login/second-factor/totp', { code: '111111' })).status, 502);
  assert.strictEqual((await op('/login/second-factor/totp', { code: '222222' })).body.code, 'Authentication.InvalidProof');
  const after = await state();
  assert.deepEqual([after.status, after.flowError], ['second-factor-required', undefined], 'a wrong code under the held id is not a spent login');
  assert.isUndefined(await withContext((context) => context.loginStep), 'the refusal ends the step');
  await op('/login/second-factor/totp', { code: '333333' });
  const ids = await Promise.all(requests.slice(2).map(async (request) => (await json(request)).requestId));
  assert.strictEqual(ids[1], ids[0]);
  assert.notStrictEqual(ids[2], ids[0], 'a definitive refusal frees the id');
});

test('another method, a new pending login or a new passkey challenge is another step with its own backend id', async () => {
  const challenge = (id: string) => tasselliSuccessResponse({ challengeId: id, publicKey: { challenge: id }, expiresAt: in5() });
  const { op, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [secondFactorLogin('cont-1', ['totp', 'recovery', 'passkey']), secondFactorLogin('cont-2', ['totp', 'recovery', 'passkey'])],
    'POST /auth/identity/login/browser/second-factor/totp': [new Response(null, { status: 502 }), new Response(null, { status: 502 })],
    'POST /auth/identity/login/browser/second-factor/recovery': [new Response(null, { status: 502 })],
    'POST /auth/identity/login/browser/second-factor/passkey': [challenge('ch-1'), challenge('ch-2')],
    'POST /auth/identity/login/browser/second-factor/passkey/complete': [new Response(null, { status: 502 }), new Response(null, { status: 502 }), new Response(null, { status: 502 })],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  await op('/login/second-factor/totp', { code: '111111' });
  await op('/login/second-factor/recovery', { code: 'aaaa-bbbb' });
  await op('/login/second-factor/passkey');
  await op('/login/second-factor/passkey/complete', { credential: { id: 'c', signature: 'one' } });
  await op('/login/second-factor/passkey/complete', { credential: { id: 'c', signature: 'two' } });
  await op('/login/second-factor/passkey');
  await op('/login/second-factor/passkey/complete', { credential: { id: 'c', signature: 'three' } });
  await op('/login/password', { login: 'a', password: 'p' });
  await op('/login/second-factor/totp', { code: '111111' });
  const sent = await Promise.all(requests.map(async (request) => [new URL(request.url).pathname.split('/browser/')[1], request.method === 'POST' ? (await json(request)).requestId : undefined]));
  const id = (path: string, nth = 0) => sent.filter(([name]) => name === path)[nth]![1];
  assert.notStrictEqual(id('second-factor/recovery'), id('second-factor/totp'), 'another method');
  assert.strictEqual(id('second-factor/passkey/complete', 1), id('second-factor/passkey/complete'), 'a new assertion for the same challenge keeps the id');
  assert.notStrictEqual(id('second-factor/passkey/complete', 2), id('second-factor/passkey/complete'), 'a new challenge');
  assert.notStrictEqual(id('second-factor/totp', 1), id('second-factor/totp'), 'a new pending login');
});

test('a second-factor method the pending login does not offer is refused before anything is held or sent', async () => {
  const { op, calls, withContext, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [secondFactorLogin('cont-1', ['totp'])],
    'POST /auth/identity/login/browser/second-factor/totp': [signedInAnswer()],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  const before = calls().length;
  for (const [path, body] of [['/login/second-factor/recovery', { code: 'aaaa-bbbb' }], ['/login/second-factor/passkey', {}], ['/login/second-factor/passkey/complete', { credential: { id: 'c' } }]] as const) {
    const answer = await op(path, body, { requestId: 'unoffered-request-0001' });
    assert.deepEqual([answer.status, answer.body.code], [400, 'Bff.MethodNotOffered'], path);
  }
  assert.strictEqual(calls().length, before, 'no upstream call');
  const held = await withContext((context) => ({ receipts: context.receipts?.length ?? 0, step: context.loginStep, pending: context.pending?.kind }));
  assert.deepEqual(held, { receipts: 1, step: undefined, pending: 'second-factor' }, 'no receipt, no held step id; the pending login stays');
  assert.strictEqual((await state()).status, 'second-factor-required');
  const signed = await op('/login/second-factor/totp', { code: '123456' }, { requestId: 'offered-request-00001' });
  assert.strictEqual(signed.body.state.status, 'authenticated');
  const replay = await op('/login/second-factor/totp', { code: '123456' }, { requestId: 'offered-request-00001' });
  assert.deepEqual([replay.status, replay.body.state.status], [200, 'authenticated'], 'a replay of the finished step answers from its receipt without a pending login');
});

test('a second-factor step with no method to check is never sent, even from a table built without ceremonyTable', async () => {
  const base = ceremonyTable({ enable: ['/login/password'] });
  const { factor: _factor, ...unchecked } = tasselliCeremonies['/login/second-factor/totp']!;
  const table = { ...base, entries: { ...base.entries, '/login/second-factor/totp': unchecked as CeremonyEntry }, routes: [...base.routes, ...ceremonyTable({ enable: ['/login/second-factor/totp'] }).routes] };
  const { op, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/identity/login/browser/password': [secondFactorLogin('cont-1', ['totp'])],
    },
    { table },
  );
  await op('/login/password', { login: 'a', password: 'p' });
  const before = calls().length;
  const refused = await op('/login/second-factor/totp', { code: '123456' });
  assert.deepEqual([refused.status, refused.body.code], [503, 'Bff.InvalidConfiguration']);
  assert.strictEqual(calls().length, before, 'nothing reaches the backend');
});

test('a factor belongs to a second-factor step of a pending login', () => {
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': { kind: 'login', access: 'anonymous', method: 'POST', path: '/x', fields: {}, requestId: 'step', factor: 'totp' } } }), /factor/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': { kind: 'login', access: 'anonymous', method: 'POST', path: '/x', fields: {}, requestId: 'step', continuation: true, factor: 'sms' as never } } }), /factor/);
  // A product second-factor step without its method is refused at construction, a start of one too.
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': { kind: 'login', access: 'anonymous', method: 'POST', path: '/x', fields: { code: field.text(64) }, requestId: 'step', continuation: true } } }), /factor/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': { kind: 'start', access: 'anonymous', method: 'POST', path: '/x', fields: {}, continuation: true, holds: 'x' } } }), /factor/);
  assert.deepEqual(
    ['/login/second-factor/totp', '/login/second-factor/recovery', '/login/second-factor/passkey', '/login/second-factor/passkey/complete'].map((path) => tasselliCeremonies[path]!.factor),
    ['totp', 'recovery', 'passkey', 'passkey'],
  );
});

// A product's identifier-selected passkey sign-in: its begin answers a continuation and the options Tasselli made for
// the person it found, with their credentials in allowCredentials; its completion takes both back.
const identifierTable = () =>
  ceremonyTable({
    entries: passkeyIdentifierLogin({
      begin: { path: '/identity/passkey/login/begin', input: ({ login }) => ({ username: login }), within: 'options', continuation: 'continuation', envelope: false },
      complete: { path: '/identity/passkey/login/complete', input: ({ credential }) => ({ response: JSON.stringify(credential) }), continuation: 'continuation', envelope: false },
      rule: field.text(64),
    }),
  });
const productContinuation = 'flow_'.padEnd(43, 'k');
const allowList = { challenge: 'abc', rpId: 'app.example', allowCredentials: [{ type: 'public-key', id: 'Y3JlZC0x' }], userVerification: 'preferred' };
const identifierBegin = (continuation = productContinuation) => new Response(JSON.stringify({ continuation, options: { challengeId: 'ch-id-1', publicKey: allowList, expiresAt: in5() } }), { status: 200, headers: { 'content-type': 'application/json' } });
const loginProof = () => new Response(JSON.stringify({ userId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a', proof: 'login-proof' }), { status: 200, headers: { 'content-type': 'application/json' } });

test('an identifier-selected passkey sign-in sends the identifier to the product begin and hands the browser only the allow-list options', async () => {
  const { op, requests, withContext, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/passkey/login/begin': [identifierBegin()],
      'POST /identity/passkey/login/complete': [loginProof()],
      'POST /auth/session/browser/login': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-l', session: { userId: '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a' } }), { cookies: [...tasselliGrantCookies(), client('binding-2')] })],
      'GET /auth/identity/state': [stateAnswer()],
    },
    { table: identifierTable() },
  );
  const begin = await op('/login/passkey/identifier', { login: 'ada@example.com' }, { requestId: 'identifier-begin-0001' });
  assert.strictEqual(begin.status, 200, JSON.stringify(begin.body));
  assert.deepEqual(begin.body, { state: null, value: { publicKey: allowList, expiresAt: begin.body.value.expiresAt } }, 'the allow-list reaches the browser as the product made it');
  assert.notInclude(JSON.stringify(begin.body), productContinuation);
  assert.notInclude(JSON.stringify(begin.body), 'ch-id-1');
  assert.deepEqual(await json(requests[1]!), { username: 'ada@example.com' });
  const stored = await withContext((context) => ({ enrollment: context.enrollment, receipts: JSON.stringify(context.receipts) }));
  assert.deepEqual([stored.enrollment?.kind, stored.enrollment?.challengeId, stored.enrollment?.continuation], ['passkey-identifier-login', 'ch-id-1', productContinuation]);
  assert.notInclude(stored.receipts, productContinuation, 'no receipt keeps the continuation');
  assert.notInclude(stored.receipts, 'ada@example.com', 'nor the identifier');
  const replay = await op('/login/passkey/identifier', { login: 'ada@example.com' }, { requestId: 'identifier-begin-0001' });
  assert.deepEqual(replay.body.value, begin.body.value, 'a replay answers the same options');

  const done = await op('/login/passkey/identifier/complete', { credential: { id: 'Y3JlZC0x', response: { signature: 's' } } });
  assert.strictEqual(done.body.state.status, 'authenticated', JSON.stringify(calls()));
  const sent = await json(requests[2]!);
  assert.deepEqual([sent.continuation, sent.challengeId, sent.response], [productContinuation, 'ch-id-1', JSON.stringify({ id: 'Y3JlZC0x', response: { signature: 's' } })]);
  assert.match(sent.requestId, /^[A-Za-z0-9_-]{43}$/);
  assert.isUndefined(await withContext((context) => context.enrollment), 'the challenge is spent');
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /identity/passkey/login/begin', 'POST /identity/passkey/login/complete', 'POST /auth/session/browser/login', 'GET /auth/identity/state']);
});

test('an identifier challenge completes only through its own completion, and a discoverable one never through it', async () => {
  const table = ceremonyTable({ entries: identifierTable().entries });
  const { op, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/passkey/login/begin': [identifierBegin(), identifierBegin()],
      'POST /auth/identity/passkey-login/browser/begin': [tasselliSuccessResponse({ challengeId: 'ch-disc', publicKey: { challenge: 'd' }, expiresAt: in5() })],
      'POST /identity/passkey/login/complete': [new Response(null, { status: 502 })],
    },
    { table },
  );
  await op('/login/passkey/identifier', { login: 'ada' });
  const crossed = await op('/login/passkey/complete', { credential: { id: 'c' } });
  assert.deepEqual([crossed.status, crossed.body.code], [409, 'Bff.ChallengeExpired'], 'the discoverable completion never spends an identifier challenge');
  await op('/login/passkey');
  const reverse = await op('/login/passkey/identifier/complete', { credential: { id: 'c' } });
  assert.deepEqual([reverse.status, reverse.body.code], [409, 'Bff.ChallengeExpired'], 'the identifier completion never spends a discoverable challenge');
  await op('/login/passkey/identifier', { login: 'ada' });
  assert.strictEqual((await op('/login/passkey/identifier/complete', { credential: { id: 'c' } })).status, 502);
  const again = await op('/login/passkey/identifier/complete', { credential: { id: 'c' } });
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.ChallengeExpired'], 'spent before the send, as the discoverable one');
  assert.deepEqual(calls().filter((call) => call.includes('complete')), ['POST /identity/passkey/login/complete']);
});

test('the product begin\'s refusal passes as it is, a malformed answer is refused, and the identifier follows its rule', async () => {
  const { op, calls, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/passkey/login/begin': [
        tasselliErrorResponse('Authentication.Denied', { status: 403 }),
        new Response(JSON.stringify({ options: { challengeId: 'ch', publicKey: {}, expiresAt: in5() } }), { status: 200, headers: { 'content-type': 'application/json' } }),
        identifierBegin('short'),
      ],
    },
    { table: identifierTable() },
  );
  const denied = await op('/login/passkey/identifier', { login: 'nobody' });
  assert.deepEqual([denied.status, denied.body.code], [403, 'Authentication.Denied']);
  for (const _ of [1, 2]) {
    const malformed = await op('/login/passkey/identifier', { login: 'ada' });
    assert.deepEqual([malformed.status, malformed.body.code], [502, 'Bff.InvalidBackendResponse'], 'a missing or malformed continuation');
  }
  assert.isUndefined(await withContext((context) => context.enrollment));
  const before = calls().length;
  for (const body of [{}, { login: '' }, { login: 'x'.repeat(65) }, { login: 'ada', extra: 1 }]) {
    assert.strictEqual((await op('/login/passkey/identifier', body)).body.code, 'Bff.InvalidInput', JSON.stringify(body));
  }
  assert.strictEqual(calls().length, before, 'nothing reaches the product route');
});

test('an identifier begin and its continuation are checked at construction', () => {
  const base = { kind: 'start', access: 'anonymous', method: 'POST', path: '/b', fields: {}, holds: 'h' } as const;
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/b': { ...base, holdsContinuation: 'continuation' } } }), /holdsContinuation/, 'a shared answer needs an answer list');
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/b': { ...base, holdsContinuation: 'continuation', answer: ['publicKey', 'continuation'] } } }), /holdsContinuation/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/b': { ...base, within: 'options', holdsContinuation: 'options' } } }), /holdsContinuation/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/b': { kind: 'write', access: 'anonymous', method: 'POST', path: '/b', fields: {}, within: 'options' } } }), /within/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/c': { kind: 'login', access: 'anonymous', method: 'POST', path: '/c', fields: {}, requestId: 'once', usesContinuation: 'continuation' } } }), /usesContinuation/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/c': { kind: 'login', access: 'anonymous', method: 'POST', path: '/c', fields: {}, requestId: 'once', uses: 'h', usesContinuation: 'challengeId' } } }), /usesContinuation/);
  assert.throws(() => passkeyIdentifierLogin({ begin: { path: '/b', continuation: 'continuation' }, complete: { path: '/c' } }), /continuation/);
  ceremonyTable({ enable: [], entries: { '/b': { ...base, holdsContinuation: 'continuation', answer: ['publicKey'] } } });
  const plain = passkeyIdentifierLogin({ begin: { path: '/b' }, complete: { path: '/auth/identity/passkey-login/browser/complete' } });
  assert.deepEqual(Object.keys(plain), ['/login/passkey/identifier', '/login/passkey/identifier/complete']);
  assert.deepEqual(plain['/login/passkey/identifier']!.fields, { login: field.text(256) });
});

// The token of an emailed confirmation link, in the format of Tasselli's one-time intents: selector, dot, secret.
const confirmationToken = `${'s'.repeat(22)}.${'t'.repeat(43)}`;
const confirmationTable = () => ceremonyTable({ enable: [], entries: { [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation' }) } });

test('an email confirmation posts the token once to the product route and answers the state, never the token', async () => {
  const { op, calls, requests, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /account/email-confirmation': [tasselliSuccessResponse({ email: 'ada@example.com' })],
    },
    { table: confirmationTable(), config: withoutProviders },
  );
  const requestId = newId();
  const answer = await op(emailConfirmationOperation, { token: confirmationToken }, { requestId });
  assert.strictEqual(answer.status, 200);
  assert.strictEqual(answer.body.state.status, 'anonymous');
  assert.notProperty(answer.body, 'value', 'no success member reaches the browser unless the entry lists it');
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /account/email-confirmation']);
  assert.deepEqual(await json(requests[1]!), { token: confirmationToken });
  assert.strictEqual(requests[1]!.headers.get('x-session-csrf'), 'csrf-1');
  // The same request again replays the stored success without a second send; the context keeps no token.
  assert.strictEqual((await op(emailConfirmationOperation, { token: confirmationToken }, { requestId })).status, 200);
  assert.strictEqual(calls().length, 2);
  await withContext((context) => assert.notInclude(JSON.stringify(context), confirmationToken));
});

test('every refusal of a confirmation token reads the same; a forbidden call, a full limit and a 5xx do not', async () => {
  const refusals = [
    tasselliErrorResponse('Authentication.InvalidProof'),
    tasselliErrorResponse('Authentication.Expired', { status: 410 }),
    tasselliErrorResponse('Authentication.AlreadyUsed', { status: 409 }),
    tasselliErrorResponse('Authentication.InvalidInput', { status: 422, extension: { params: { field: 'token' } } }),
  ];
  const kept = [
    [tasselliErrorResponse('Account.Forbidden', { status: 403 }), 'Account.Forbidden', 403],
    [tasselliErrorResponse('Authentication.AttemptsExceeded', { status: 429, retryAfterSeconds: 30 }), 'Authentication.AttemptsExceeded', 429],
    [tasselliErrorResponse('Server.Unavailable', { status: 503 }), 'Server.Unavailable', 503],
  ] as const;
  const { op } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /account/email-confirmation': [...refusals, ...kept.map(([response]) => response)],
    },
    { table: confirmationTable(), config: withoutProviders },
  );
  const seen: unknown[] = [];
  for (const _ of refusals) {
    const answer = await op(emailConfirmationOperation, { token: confirmationToken });
    const { traceId: _trace, ...body } = answer.body;
    seen.push([answer.status, body]);
  }
  for (const item of seen) assert.deepEqual(item, [400, { code: 'Authentication.InvalidProof', source: 'backend', status: 400 }]);
  for (const [, code, status] of kept) {
    const answer = await op(emailConfirmationOperation, { token: confirmationToken });
    assert.deepEqual([answer.body.code, answer.status], [code, status]);
  }
});

test('a GET of the confirmation operation is refused before anything is sent, and an empty token is bad input', async () => {
  const { op, send, ceremonies, calls } = setup({}, { table: confirmationTable(), config: withoutProviders });
  const get = await send(ceremonies.operation(emailConfirmationOperation), { url: `https://app.example/api${emailConfirmationOperation}?token=${confirmationToken}` });
  assert.strictEqual(get.status, 405);
  assert.strictEqual((await op(emailConfirmationOperation, { token: '' })).body.code, 'Bff.InvalidInput');
  assert.strictEqual((await op(emailConfirmationOperation, { token: 'x'.repeat(513) })).body.code, 'Bff.InvalidInput');
  assert.deepEqual(calls(), []);
});

test('the confirmation entry passes only the success members it lists, and the link page headers keep the token in', async () => {
  const table = ceremonyTable({ enable: [], entries: { [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation', answer: ['next'] }) } });
  const { op } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /account/email-confirmation': [tasselliSuccessResponse({ next: '/welcome', email: 'ada@example.com' })],
    },
    { table, config: withoutProviders },
  );
  assert.deepEqual((await op(emailConfirmationOperation, { token: confirmationToken })).body.value, { next: '/welcome' });
  assert.deepEqual({ ...linkPageHeaders }, { 'referrer-policy': 'no-referrer', 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex' });
  assert.isTrue(Object.isFrozen(linkPageHeaders));
});

test('a token that fails the strict pattern reads like a refused one and reaches no backend', async () => {
  const table = ceremonyTable({ enable: [], entries: { [emailConfirmationOperation]: emailConfirmation({ path: '/account/email-confirmation', token: /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/ }) } });
  const { op, calls } = setup({}, { table, config: withoutProviders });
  for (const token of ['not-a-token', `${confirmationToken}=`, confirmationToken.replace('.', '')]) {
    const answer = await op(emailConfirmationOperation, { token });
    const { traceId: _trace, ...body } = answer.body;
    assert.deepEqual([answer.status, body], [400, { code: 'Authentication.InvalidProof', source: 'backend', status: 400 }], token);
  }
  assert.strictEqual((await op(emailConfirmationOperation, { token: confirmationToken, extra: 1 })).body.code, 'Bff.InvalidInput', 'a wrong field is still bad input');
  assert.deepEqual(calls(), []);
});

test('a refusal keeps the codes that mean something else: Conflict, PasswordWriteRefused and PasswordPolicy', async () => {
  const kept = [
    tasselliErrorResponse('Authentication.Conflict', { status: 409 }),
    tasselliErrorResponse('Authentication.PasswordWriteRefused', { status: 409 }),
    tasselliErrorResponse('Authentication.PasswordPolicy', { status: 422 }),
  ];
  const table = ceremonyTable({ enable: [], entries: { '/registration/complete': emailConfirmation({ path: '/identity/registration/complete', password: 'password' }) } });
  const { op } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'POST /identity/registration/complete': kept }, { table, config: withoutProviders });
  for (const [code, status] of [['Authentication.Conflict', 409], ['Authentication.PasswordWriteRefused', 409], ['Authentication.PasswordPolicy', 422]] as const) {
    const answer = await op('/registration/complete', { token: confirmationToken, password: 'correct horse battery' });
    assert.deepEqual([answer.body.code, answer.status], [code, status]);
  }
});

test('a 204 completion answers the state and no value, with or without a listed answer, and sends the password field', async () => {
  const table = ceremonyTable({
    enable: [],
    entries: {
      '/registration/complete': emailConfirmation({ path: '/identity/registration/complete', password: 'password' }),
      '/registration/finish': emailConfirmation({ path: '/identity/registration/finish', answer: ['next'] }),
    },
  });
  const { op, requests } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/registration/complete': [new Response(null, { status: 204 })],
      'POST /identity/registration/finish': [new Response(null, { status: 204 })],
    },
    { table, config: withoutProviders },
  );
  const completed = await op('/registration/complete', { token: confirmationToken, password: 'correct horse battery' });
  assert.strictEqual(completed.status, 200, JSON.stringify(completed.body));
  assert.notProperty(completed.body, 'value');
  assert.deepEqual(await json(requests[1]!), { token: confirmationToken, password: 'correct horse battery' });
  const finished = await op('/registration/finish', { token: confirmationToken });
  assert.strictEqual(finished.status, 200, JSON.stringify(finished.body));
  assert.notProperty(finished.body, 'value');
  assert.strictEqual((await op('/registration/finish', { token: confirmationToken, password: 'x' })).body.code, 'Bff.InvalidInput', 'no password field unless named');
});

test('a lost answer of a confirmation: the same request id replays the success, and a send the BFF never finished answers OutcomeUnknown', async () => {
  const { op, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /account/email-confirmation': [tasselliSuccessResponse({}), tasselliErrorResponse('Server.Unavailable', { status: 503 })],
    },
    { table: confirmationTable(), config: withoutProviders },
  );
  // The BFF confirmed, the browser lost the answer and retries with the request id it kept.
  const requestId = newId();
  assert.strictEqual((await op(emailConfirmationOperation, { token: confirmationToken }, { requestId })).status, 200);
  const replay = await op(emailConfirmationOperation, { token: confirmationToken }, { requestId });
  assert.strictEqual(replay.status, 200);
  assert.strictEqual(calls().filter((call) => call === 'POST /account/email-confirmation').length, 1, 'the replay sent nothing');
  // The backend may have confirmed before it failed: the retry is not sent again.
  const unknownId = newId();
  assert.strictEqual((await op(emailConfirmationOperation, { token: confirmationToken }, { requestId: unknownId })).status, 503);
  const retry = await op(emailConfirmationOperation, { token: confirmationToken }, { requestId: unknownId });
  assert.deepEqual([retry.status, retry.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.strictEqual(calls().filter((call) => call === 'POST /account/email-confirmation').length, 2);
});

test('a confirmation is admitted as every write: no CSRF token, another origin or a cross-site fetch reach no backend', async () => {
  const { op, calls } = setup({}, { table: confirmationTable(), config: withoutProviders });
  for (const headers of [{ 'x-app-csrf': 'x'.repeat(43) }, { origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }] as Record<string, string>[]) {
    const answer = await op(emailConfirmationOperation, { token: confirmationToken }, { headers });
    assert.deepEqual([answer.status, answer.body.code], [403, 'Bff.CsrfRejected']);
  }
  assert.deepEqual(calls(), []);
});

test('the reset and email login entries refuse a token Tasselli would answer with a 500 before it is sent', async () => {
  const { op, calls } = setup({ 'GET /auth/session/browser/context': [contextAnswer()] });
  // Same characters, but the selector's unused bits are set: the 0.29 backend throws on it.
  const nonCanonical = `${'s'.repeat(21)}h.${'t'.repeat(42)}w`;
  for (const token of [nonCanonical, `${'s'.repeat(21)}g.${'t'.repeat(42)}x`, 'link-token']) {
    const reset = await op('/password-reset/complete', { token, newPassword: 'a good long password' });
    const { traceId: _trace, ...body } = reset.body;
    assert.deepEqual([reset.status, body], [400, { code: 'Authentication.InvalidProof', source: 'backend', status: 400 }], token);
    const login = await op('/login/email-link/complete', { token });
    assert.deepEqual([login.status, login.body.code], [400, 'Bff.InvalidInput'], token);
  }
  assert.deepEqual(calls(), []);
});

test('a reset keeps the answers with their own meaning: a policy refusal, a refused write and a conflict', async () => {
  const { op } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/password-reset/browser/complete': [
      tasselliErrorResponse('Authentication.PasswordPolicy', { status: 422 }),
      tasselliErrorResponse('Authentication.PasswordWriteRefused', { status: 409 }),
      tasselliErrorResponse('Authentication.Conflict', { status: 409 }),
      tasselliErrorResponse('Authentication.InvalidProof'),
    ],
  });
  const answers = [];
  for (let i = 0; i < 4; i++) answers.push(await op('/password-reset/complete', { token: canonicalToken, newPassword: 'a good long password' }));
  assert.deepEqual(
    answers.map((answer) => [answer.status, answer.body.code]),
    [
      [422, 'Authentication.PasswordPolicy'],
      [409, 'Authentication.PasswordWriteRefused'],
      [409, 'Authentication.Conflict'],
      [400, 'Authentication.InvalidProof'],
    ],
  );
});

test('a new password over 4096 encoded bytes is refused as too long, before the backend, and the link stays usable', async () => {
  const { op, calls, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/password-reset/browser/complete': [tasselliSuccessResponse({})],
  });
  // 1366 three-byte characters are 4098 bytes: within 4096 characters, over 4096 bytes, and over 8 KB with a few more.
  for (const password of ['€'.repeat(1366), 'a'.repeat(4097), '\u0001'.repeat(700)]) {
    const answer = await op('/password-reset/complete', { token: canonicalToken, newPassword: password });
    assert.deepEqual([answer.status, answer.body.code, answer.body.params], [422, 'Bff.PasswordTooLong', { field: 'newPassword' }]);
  }
  assert.deepEqual(calls(), []);
  const kept = await op('/password-reset/complete', { token: canonicalToken, newPassword: '€'.repeat(1365) });
  assert.strictEqual(kept.status, 200, 'the same link still completes with a password that fits');
  const sent = await requests.at(-1)!.clone().text();
  assert.isBelow(new TextEncoder().encode(sent).byteLength, 8192);
});

test('with a product check, a refused state refuses every signed-in ceremony before its upstream call; sign-out still runs', async () => {
  const { op, send, ceremonies, calls, withContext } = setup(
    {
      'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
      'POST /auth/session/browser/logout': [new Response(null, { status: 204 })],
    },
    { stateCheck: () => false },
  );
  await withContext((context) => signedIn(context));
  const refused = { code: 'Bff.InvalidBackendResponse', source: 'bff', status: 502 };
  const read = await send(ceremonies.operation('/factors'), { url: 'https://app.example/api/factors' });
  const { traceId: _t1, ...readBody } = await read.json();
  assert.deepEqual([read.status, readBody], [502, refused]);
  for (const [path, body] of [['/password/change', { currentPassword: 'old one', newPassword: 'a new one' }], ['/factors/recovery-codes', {}], ['/session/revoke-others', {}], ['/step-up/totp', {}]] as const) {
    const answer = await op(path, body);
    const { traceId: _t, ...rest } = answer.body;
    assert.deepEqual([answer.status, rest], [502, refused], path);
  }
  assert.deepEqual(new Set(calls()), new Set(['GET /auth/identity/state']), 'only the state was read');
  // Leaving is always possible.
  assert.strictEqual((await op('/session/sign-out', {})).status, 200);
});

test('with a product check, an accepted state lets the signed-in ceremony run as before', async () => {
  const { send, ceremonies, calls, withContext } = setup(
    {
      'GET /auth/identity/state': [stateAnswer()],
      'GET /auth/identity/factors': [tasselliSuccessResponse([])],
    },
    { stateCheck: (identity) => identity.userId === tasselliTestUserId },
  );
  await withContext((context) => signedIn(context));
  const read = await send(ceremonies.operation('/factors'), { url: 'https://app.example/api/factors' });
  assert.strictEqual(read.status, 200);
  assert.deepEqual((await read.json()).value, []);
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'GET /auth/identity/factors'], 'the answer reuses the state the check read: the request sent no write');
});

test('without a product check the ceremonies read no extra state', async () => {
  const { send, ceremonies, calls, withContext } = setup({ 'GET /auth/identity/factors': [tasselliSuccessResponse([])], 'GET /auth/identity/state': [stateAnswer()] });
  await withContext((context) => signedIn(context));
  assert.strictEqual((await send(ceremonies.operation('/factors'), { url: 'https://app.example/api/factors' })).status, 200);
  assert.deepEqual(calls(), ['GET /auth/identity/factors', 'GET /auth/identity/state']);
});

test('a product that checks only the product slot (stateProduct) gates signed-in ceremonies the same way', async () => {
  const { op, ceremonies, send, calls, withContext } = setup(
    { 'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState({ product: { schema: 'unknown' } })), tasselliSuccessResponse(tasselliAuthenticationState({ product: { schema: 'unknown' } }))] },
    { stateProduct: () => undefined },
  );
  await withContext((context) => signedIn(context));
  const read = await send(ceremonies.operation('/factors'), { url: 'https://app.example/api/factors' });
  assert.strictEqual(read.status, 502);
  const change = await op('/password/change', { currentPassword: 'old one', newPassword: 'a new one' });
  assert.deepEqual([change.status, change.body.code], [502, 'Bff.InvalidBackendResponse']);
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'GET /auth/identity/state'], 'no upstream call of either operation');
});

const notes = (extra: Partial<CeremonyEntry> = {}) =>
  ceremonyTable({
    enable: [],
    entries: { '/notes/add': { kind: 'write', access: 'session', method: 'POST', path: '/notes', fields: { text: field.text(100) }, answer: 'value', retry: 'idempotent', ...extra } as CeremonyEntry },
  });

test('a certified idempotent write whose answer was lost runs again with the same key, then replays from its receipt', async () => {
  const { op, withContext, calls, requests } = setup(
    { 'POST /notes': [new Response(null, { status: 503 }), tasselliSuccessResponse({ id: 'n1' })], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] },
    { table: notes() },
  );
  await withContext((context) => signedIn(context));
  const lost = await op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0100' });
  assert.strictEqual(lost.status, 503);
  const held = await withContext((context) => context.receipts?.[0]);
  assert.strictEqual(held?.outcome, 'unknown');
  assert.match(String(held?.key), /^[A-Za-z0-9_-]{43}$/, 'a Kit-random key, not the browser id');
  const again = await op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0100' });
  assert.deepEqual([again.status, again.body.value], [200, { id: 'n1' }]);
  const replay = await op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0100' });
  assert.deepEqual([replay.status, replay.body.value], [200, { id: 'n1' }]);
  assert.deepEqual(calls().filter((call) => call === 'POST /notes'), ['POST /notes', 'POST /notes'], 'the replay reaches no backend');
  const keys = requests.filter((request) => new URL(request.url).pathname === '/notes').map((request) => request.headers.get('idempotency-key'));
  assert.deepEqual(keys, [held!.key, held!.key]);
  const other = await op('/notes/add', { text: 'another' }, { requestId: 'browser-request-0100' });
  assert.deepEqual([other.status, other.body.code], [409, 'Bff.RequestConflict']);
});

test('a repeat of a lost idempotent write that is refused keeps its key: the 429 says nothing of the first send', async () => {
  const { op, withContext, requests } = setup(
    { 'POST /notes': [new Response(null, { status: 503 }), new Response(null, { status: 429 }), tasselliSuccessResponse({ id: 'n1' })], 'GET /auth/identity/state': [stateAnswer()] },
    { table: notes() },
  );
  await withContext((context) => signedIn(context));
  const add = (text: string) => op('/notes/add', { text }, { requestId: 'browser-request-0103' });
  assert.strictEqual((await add('hello')).status, 503);
  assert.strictEqual((await add('hello')).status, 429);
  const changed = await add('another');
  assert.deepEqual([changed.status, changed.body.code], [409, 'Bff.RequestConflict']);
  assert.deepEqual((await add('hello')).body.value, { id: 'n1' });
  const keys = requests.filter((request) => new URL(request.url).pathname === '/notes').map((request) => request.headers.get('idempotency-key'));
  assert.deepEqual([keys.length, new Set(keys).size], [3, 1]);
});

test('a lost idempotent write is not sent again from another binding', async () => {
  const { op, withContext, calls } = setup({ 'POST /notes': [new Response(null, { status: 503 })] }, { table: notes() });
  await withContext((context) => signedIn(context));
  await op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0101' });
  await withContext((context) => void (context.bindingId = 'another-binding'));
  const stale = await op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0101' });
  assert.deepEqual([stale.status, stale.body.code], [409, 'Bff.BindingChanged']);
  assert.deepEqual(calls(), ['POST /notes']);
});

test('retry is declared only where a repeat is safe, and marks its route idempotent', () => {
  assert.ok(notes().routes.some((route) => route.method === 'POST' && route.path.test('/notes') && route.idempotent));
  for (const extra of [{ oneTime: true }, { stepUp: 'proof' }, { kind: 'login', requestId: 'step' }, { proof: true, answer: undefined }, { retry: 'always' }] as Partial<CeremonyEntry>[]) {
    assert.throws(() => notes(extra), TypeError, undefined, JSON.stringify(extra));
  }
});

test('a duplicate submission across two processes on one store reaches the backend once', async () => {
  const store = memoryContextStore();
  const first = setup({ 'POST /notes': [tasselliSuccessResponse({ id: 'n1' })], 'GET /auth/identity/state': [stateAnswer()] }, { table: notes({ retry: undefined }), store });
  await first.withContext((context) => signedIn(context));
  const done = await first.op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0102' });
  assert.strictEqual(done.status, 200);
  const second = setup({ 'GET /auth/identity/state': [stateAnswer()] }, { table: notes({ retry: undefined }), store });
  second.adopt(first.browser()!, first.csrf()!);
  const duplicate = await second.op('/notes/add', { text: 'hello' }, { requestId: 'browser-request-0102' });
  assert.deepEqual([duplicate.status, duplicate.body.value], [200, { id: 'n1' }]);
  assert.deepEqual(second.calls(), ['GET /auth/identity/state'], 'no second write');
});

const checks = (extra: Partial<CeremonyEntry> = {}) =>
  ceremonyTable({
    enable: [],
    entries: {
      '/codes/check': {
        kind: 'write',
        access: 'session',
        method: 'POST',
        path: '/codes/{kind}',
        fields: { kind: field.text(10, { pattern: /^[a-z]+$/ }), response: field.text(10) },
        input: ({ response }) => ({ code: response }),
        output: (answer) => ({ ok: (answer as { valid: boolean }).valid }),
        ...extra,
      } as CeremonyEntry,
    },
  });

test('product adapters shape the upstream body and the browser value; path parameters come from the checked fields', async () => {
  const { op, withContext, requests } = setup({ 'POST /codes/totp': [tasselliSuccessResponse({ valid: true, internal: 'not for the browser' })], 'GET /auth/identity/state': [stateAnswer()] }, { table: checks() });
  await withContext((context) => signedIn(context));
  const answer = await op('/codes/check', { kind: 'totp', response: '123456' });
  assert.deepEqual([answer.status, answer.body.value], [200, { ok: true }]);
  assert.deepEqual(await json(requests[0]!), { code: '123456' });
});

test('an input adapter cannot set the fields the Kit owns, and its refusals answer as the product chose', async () => {
  {
    const { op, withContext, calls } = setup({}, { table: checks({ input: () => ({ requestId: 'forged' }) }) });
    await withContext((context) => signedIn(context));
    assert.deepEqual([(await op('/codes/check', { kind: 'totp', response: '1' })).status, calls()], [500, []]);
  }
  {
    const refuse = () => {
      throw new AppError('Codes.TooShort', 422);
    };
    const { op, withContext, calls } = setup({}, { table: checks({ input: refuse }) });
    await withContext((context) => signedIn(context));
    const refused = await op('/codes/check', { kind: 'totp', response: '1' });
    assert.deepEqual([refused.status, refused.body.code, calls()], [422, 'Codes.TooShort', []]);
  }
  {
    const { op, withContext } = setup({}, { table: checks({ input: () => { throw new Error('bug'); } }) });
    await withContext((context) => signedIn(context));
    assert.strictEqual((await op('/codes/check', { kind: 'totp', response: '1' })).body.code, 'Bff.InvalidInput');
  }
  assert.throws(() => checks({ kind: 'login', requestId: 'step', output: () => 1 } as Partial<CeremonyEntry>), TypeError);
});

test('recovery codes reach the browser once and never the stored context, adapted or not', async () => {
  const table = ceremonyTable({ enable: ['/factors/recovery-codes'], entries: { '/codes/fresh': { ...tasselliCeremonies['/factors/recovery-codes']!, output: (answer: unknown) => ({ shown: answer }) } as CeremonyEntry } });
  const codes = () => tasselliSuccessResponse({ codes: ['CODE-AAAA-1111', 'CODE-BBBB-2222'] });
  const { op, withContext } = setup({ 'POST /auth/identity/factors/recovery-codes': [codes(), codes()], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] }, { table });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  const plain = await op('/factors/recovery-codes', {}, { requestId: 'browser-request-0200' });
  assert.include(JSON.stringify(plain.body), 'CODE-AAAA-1111');
  await withContext((context) => void (context.stepUp = { token: 'proof-2', expiresAt: Date.now() + 60_000, binding: context.bindingId! }));
  const adapted = await op('/codes/fresh', {}, { requestId: 'browser-request-0201' });
  assert.include(JSON.stringify(adapted.body.value), 'CODE-BBBB-2222');
  const stored = await withContext((context) => JSON.stringify(context));
  assert.notInclude(stored, 'CODE-AAAA');
  assert.notInclude(stored, 'CODE-BBBB');
  assert.strictEqual((await op('/codes/fresh', {}, { requestId: 'browser-request-0201' })).body.code, 'Bff.OneTimeResponseAlreadyDelivered');
});

const guarded = (extra: Partial<CeremonyEntry>) =>
  ceremonyTable({ enable: [], entries: { '/notes/add': { kind: 'write', access: 'session', method: 'POST', path: '/notes', fields: {}, ...extra } as CeremonyEntry } });
const restricted = (kind: string | null, recovery = false) =>
  tasselliSuccessResponse(tasselliAuthenticationState({ degradedRecovery: recovery, session: { restriction: kind ? { kind, expiresAt: null } : null } }));

test('restrictions refuse each restricted session kind and a recovery session they do not list, before the upstream call', async () => {
  for (const [kind, recovery] of [['setupRequired', false], ['enrollmentOnly', false], ['passwordChangeRequired', false], [null, true]] as const) {
    const { op, withContext, calls } = setup({ 'GET /auth/identity/state': [restricted(kind, recovery)] }, { table: guarded({ restrictions: [] }) });
    await withContext((context) => signedIn(context));
    const refused = await op('/notes/add', {});
    assert.deepEqual([refused.status, refused.body.code, refused.body.params], [403, 'Bff.SessionRestricted', { restriction: kind ?? 'recovery' }]);
    assert.deepEqual(calls(), ['GET /auth/identity/state'], 'no upstream call');
  }
  const { op, withContext, calls } = setup(
    { 'GET /auth/identity/state': [restricted('setupRequired'), stateAnswer(), restricted('setupRequired', true)], 'POST /notes': [tasselliSuccessResponse(null)] },
    { table: guarded({ restrictions: ['setupRequired'] }) },
  );
  await withContext((context) => signedIn(context));
  assert.strictEqual((await op('/notes/add', {})).status, 200, 'a listed kind runs');
  const both = await op('/notes/add', {});
  assert.deepEqual([both.status, both.body.params], [403, { restriction: 'recovery' }], 'every restriction of the session must be listed');
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /notes', 'GET /auth/identity/state', 'GET /auth/identity/state']);
});

test('a product policy refuses with one code, a throw counts as a refusal, and an anonymous browser signs in first', async () => {
  for (const allow of [() => false, () => { throw new Error('policy bug'); }]) {
    const { op, withContext, calls } = setup({ 'GET /auth/identity/state': [stateAnswer()] }, { table: guarded({ allow }) });
    await withContext((context) => signedIn(context));
    const refused = await op('/notes/add', {});
    assert.deepEqual([refused.status, refused.body.code], [403, 'Bff.OperationRefused']);
    assert.deepEqual(calls(), ['GET /auth/identity/state']);
  }
  const { op, calls } = setup({}, { table: guarded({ allow: () => true }) });
  assert.deepEqual([(await op('/notes/add', {})).status, calls()], [401, []]);
  assert.throws(() => guarded({ access: 'anonymous', allow: () => true }), TypeError);
  assert.throws(() => guarded({ restrictions: ['locked' as never] }), TypeError);
});

test('a 429 of the backend drops the receipt and passes Retry-After, so the same request id runs once more later', async () => {
  const { op, withContext, calls } = setup(
    { 'POST /notes': [tasselliErrorResponse('Authentication.RateLimited', { status: 429, headers: { 'retry-after': '7' } }), tasselliSuccessResponse(null)], 'GET /auth/identity/state': [stateAnswer()] },
    { table: guarded({}) },
  );
  await withContext((context) => signedIn(context));
  const limited = await op('/notes/add', {}, { requestId: 'browser-request-0300' });
  assert.deepEqual([limited.status, limited.body.retryAfterSeconds, limited.response.headers.get('retry-after')], [429, 7, '7']);
  assert.isUndefined(await withContext((context) => context.receipts?.find((receipt) => receipt.id === 'browser-request-0300')));
  assert.strictEqual((await op('/notes/add', {}, { requestId: 'browser-request-0300' })).status, 200);
  assert.deepEqual(calls().filter((call) => call === 'POST /notes').length, 2);
});

test('a 401 authentication lockout of the backend passes Retry-After to the browser; another 401 does not', async () => {
  const { op, withContext } = setup(
    {
      'POST /notes': [
        new Response(JSON.stringify({ code: 'Authentication.AttemptsExceeded' }), { status: 401, headers: { 'content-type': 'application/json', 'retry-after': '7' } }),
        tasselliErrorResponse('Authentication.StepUpRequired', { status: 401, headers: { 'retry-after': '7' } }),
      ],
      'GET /auth/identity/state': [stateAnswer()],
    },
    { table: guarded({}) },
  );
  await withContext((context) => signedIn(context));
  const locked = await op('/notes/add', {}, { requestId: 'browser-request-0310' });
  assert.deepEqual([locked.status, locked.body.code, locked.body.retryAfterSeconds, locked.response.headers.get('retry-after')], [401, 'Authentication.AttemptsExceeded', 7, '7']);
  const refused = await op('/notes/add', {}, { requestId: 'browser-request-0311' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.retryAfterSeconds, refused.response.headers.get('retry-after')], [401, 'Authentication.StepUpRequired', undefined, null]);
});

test('an alias serves an entry under a product path with receipts of its own; a write may take PUT from the browser and upstream', async () => {
  const table = ceremonyTable({
    enable: ['/password/change'],
    aliases: { '/account/password': '/password/change' },
    entries: { '/profile/save': { kind: 'write', access: 'session', method: 'PUT', path: '/profile', fields: { name: field.text(40) }, methods: ['PUT'] } as CeremonyEntry },
  });
  assert.strictEqual(table.entries['/account/password'], table.entries['/password/change']);
  const { op, withContext, calls, requests } = setup(
    { 'POST /auth/identity/password': [new Response(null, { status: 204 })], 'PUT /profile': [new Response(null, { status: 204 })], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] },
    { table },
  );
  await withContext((context) => signedIn(context));
  const body = { currentPassword: 'old one', newPassword: 'a new one' };
  assert.strictEqual((await op('/account/password', body, { requestId: 'browser-request-0400' })).status, 200);
  assert.deepEqual([(await op('/password/change', body, { requestId: 'browser-request-0400' })).body.code], ['Bff.RequestConflict']);
  assert.strictEqual((await op('/profile/save', { name: 'A' })).status, 405, 'POST is not listed');
  assert.strictEqual((await op('/profile/save', { name: 'A' }, { method: 'PUT' })).status, 200);
  assert.deepEqual(calls().filter((call) => !call.includes('state')), ['POST /auth/identity/password', 'PUT /profile']);
  assert.deepEqual(await json(requests.at(-2)!), { name: 'A' });
  assert.throws(() => ceremonyTable({ enable: [], aliases: { '/a': '/missing' } }), TypeError);
  assert.throws(() => ceremonyTable({ enable: ['/factors'], aliases: { '/factors': '/factors' } }), TypeError);
});

test('an explicit refresh renews once through a receipt, and a refused one ends the session with 401', async () => {
  const table = ceremonyTable({ enable: [], entries: { '/session/refresh': { kind: 'refresh', access: 'session', method: 'POST', path: '', fields: {} } } });
  const { op, withContext, calls } = setup(
    {
      'POST /auth/session/browser/refresh': [tasselliSessionResponse(tasselliSessionGrant({ csrfToken: 'csrf-r' }), { cookies: tasselliGrantCookies({ access: 'a2' }) }), tasselliSessionErrorResponse('Authentication.InvalidSession')],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    },
    { table },
  );
  await withContext((context) => signedIn(context));
  assert.strictEqual((await op('/session/refresh', {}, { requestId: 'browser-request-0500' })).status, 200);
  assert.strictEqual((await op('/session/refresh', {}, { requestId: 'browser-request-0500' })).status, 200, 'a repeat replays');
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}access`]?.value), 'a2');
  const refused = await op('/session/refresh', {}, { requestId: 'browser-request-0501' });
  assert.deepEqual([refused.status, refused.body.code], [401, 'Bff.SessionExpired']);
  assert.isUndefined(await withContext((context) => context.cookies[`${prefix}refresh`]));
  assert.deepEqual(calls().filter((call) => call.includes('refresh')).length, 2);
});

test('a security reset finish ends the session only after the backend succeeded', async () => {
  const table = ceremonyTable({
    enable: [],
    entries: { '/security-reset/finish': { kind: 'write', access: 'session', method: 'POST', path: '/security-reset/finish', fields: {}, endsSession: 'securityResetFinished' } as CeremonyEntry },
  });
  const { op, withContext } = setup(
    { 'POST /security-reset/finish': [new Response(null, { status: 503 }), new Response(null, { status: 204 })], 'GET /auth/identity/state': [stateAnswer()] },
    { table },
  );
  await withContext((context) => {
    signedIn(context);
    context.authReturn = 'settings';
  });
  assert.strictEqual((await op('/security-reset/finish', {}, { requestId: 'browser-request-0600' })).status, 503);
  const kept = await withContext((context) => ({ refresh: context.cookies[`${prefix}refresh`]?.value, authReturn: context.authReturn }));
  assert.deepEqual(kept, { refresh: 'r1', authReturn: 'settings' }, 'a failed finish clears nothing');
  const finished = await op('/security-reset/finish', {}, { requestId: 'browser-request-0601' });
  assert.deepEqual([finished.status, finished.body.state.status], [200, 'anonymous']);
  const after = await withContext((context) => ({ cookies: Object.keys(context.cookies), authReturn: context.authReturn, csrf: context.backendCsrf }));
  assert.deepEqual(after, { cookies: [], authReturn: undefined, csrf: undefined });
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, endsSession: 'securityResetFinished' } } }), TypeError);
});

test('a product shape answers its own success body and status; errors keep the Kit body and replays stay private unless shaped in', async () => {
  const seen: Array<{ replayed: boolean; requestId?: string }> = [];
  const table = ceremonyTable({
    enable: [],
    entries: {
      '/notes/add': {
        kind: 'write',
        access: 'session',
        method: 'POST',
        path: '/notes',
        fields: { text: field.text(10) },
        answer: 'value',
        shape: (reply) => (seen.push({ replayed: reply.replayed, requestId: reply.requestId }), { status: 201, body: { data: reply.value, state: reply.state?.status } }),
      } as CeremonyEntry,
      '/notes/touch': { kind: 'write', access: 'session', method: 'POST', path: '/notes/touch', fields: {}, shape: () => ({ status: 204, body: { ignored: true } }) } as CeremonyEntry,
      '/notes/broken': { kind: 'write', access: 'session', method: 'POST', path: '/notes/broken', fields: {}, shape: () => ({ status: 302 }) } as CeremonyEntry,
    },
  });
  const { op, withContext, send, ceremonies, csrf } = setup(
    {
      'POST /notes': [tasselliSuccessResponse({ id: 'n1' }), tasselliErrorResponse('Notes.Full', { status: 409 })],
      'POST /notes/touch': [new Response(null, { status: 204 })],
      'POST /notes/broken': [new Response(null, { status: 204 })],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
    },
    { table },
  );
  await withContext((context) => signedIn(context));
  const created = await op('/notes/add', { text: 'a' }, { requestId: 'browser-request-0700' });
  assert.deepEqual([created.status, created.body], [201, { data: { id: 'n1' }, state: 'authenticated' }]);
  const replayed = await op('/notes/add', { text: 'a' }, { requestId: 'browser-request-0700' });
  assert.deepEqual([replayed.status, replayed.body], [201, { data: { id: 'n1' }, state: 'authenticated' }]);
  assert.deepEqual(seen, [{ replayed: false, requestId: 'browser-request-0700' }, { replayed: true, requestId: 'browser-request-0700' }]);
  const refused = await op('/notes/add', { text: 'b' });
  assert.deepEqual([refused.status, refused.body.code], [409, 'Notes.Full'], 'an error is never shaped into a success');
  const touched = await send(ceremonies.operation('/notes/touch'), {
    method: 'POST',
    url: 'https://app.example/api/notes/touch',
    headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf()!, 'x-app-request-id': 'browser-request-0701' },
    body: '{}',
  });
  assert.deepEqual([touched.status, await touched.text()], [204, ''], 'a 204 carries no body');
  assert.strictEqual((await op('/notes/broken', {})).status, 500);
});

test('getState with renew=false never refreshes the session: neither a lapsed credential nor a refused one, from a refused place or not', async () => {
  const refresh = 'POST /auth/session/browser/refresh';
  const { send, ceremonies, withContext, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState()), tasselliErrorResponse('Authentication.Unauthorized', { status: 401 }), tasselliErrorResponse('Authentication.AccessDenied', { status: 403 }), tasselliErrorResponse('Authentication.Unauthorized', { status: 401 }), tasselliSuccessResponse(tasselliAuthenticationState())],
    [refresh]: [tasselliSessionResponse(tasselliSessionGrant(), { cookies: tasselliGrantCookies({ client: null }) })],
  });
  await withContext((context) => signedIn(context));
  const read = async (query = '?renew=false') => (await send(ceremonies.getState, { url: `https://app.example/api/state${query}` })).json();
  const good = await read();
  assert.deepEqual([good.status, 'serverTime' in good], ['authenticated', false]);
  const lapsed = await read();
  assert.deepEqual([lapsed.status, lapsed.error, lapsed.binding], ['unavailable', { code: 'Bff.SessionNotRenewed', status: 401 }, good.binding], 'the same session, as far as this browser knows');
  assert.isTrue(Math.abs(Date.parse(lapsed.serverTime) - Date.now()) < 5_000);
  const refused = await read();
  assert.deepEqual([refused.error.code, refused.binding], ['Authentication.AccessDenied', good.binding]);
  assert.isTrue(await withContext((context) => 'accessRefused' in context), 'the refused place is remembered');
  await withContext((context) => void (context.cookies[`${prefix}access`]!.expiresAt = Date.now() - 1));
  const before = calls().length;
  assert.strictEqual((await read()).error.code, 'Bff.SessionNotRenewed');
  assert.strictEqual(calls().length, before, 'nothing is sent once the credential lapsed');
  assert.notInclude(calls(), refresh);
  for (const query of ['?renew=true', '?renew=', '?renew=false&renew=false']) assert.strictEqual((await read(query)).code, 'Bff.InvalidInput', query);
  const person = await read('');
  assert.deepEqual([person.status, calls().includes(refresh)], ['authenticated', true], 'a read of the person renews as before');
});

test('getState with renew=false stores nothing for a credential that only lapsed, so a refresh in another process keeps its write', async () => {
  const { store, log, inner } = countedStore();
  const { send, ceremonies, withContext, browser } = setup({ 'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState())] }, { store });
  await withContext((context) => signedIn(context));
  // The page was read before, so the context has its ids.
  await send(ceremonies.getState, {});
  await withContext((context) => {
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 20;
    context.stepUp = { proof: 'p', binding: 'b', expiresAt: Date.now() + 20 } as never;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Another process has the record open for a write that renews the session.
  let opened!: () => void;
  let answered!: () => void;
  const reading = new Promise<void>((resolve) => (opened = resolve));
  const refreshed = createContextLayer({ config: withGoogle, store: inner }).withContext(requestEvent({ method: 'POST', cookies: { '__Host-app-context': browser()! } }), async (context) => {
    opened();
    await new Promise<void>((resolve) => (answered = resolve));
    context.cookies[`${prefix}access`] = { value: 'a2', expiresAt: Date.now() + 300_000, path: '/' };
  });
  await reading;
  log.length = 0;
  const read = async () => (await send(ceremonies.getState, { url: 'https://app.example/api/state?renew=false' })).json();
  assert.strictEqual((await read()).error.code, 'Bff.SessionNotRenewed');
  assert.deepEqual(log.filter((entry) => !entry.startsWith('read')), []);
  answered();
  await refreshed;
  assert.strictEqual(await withContext((context) => context.cookies[`${prefix}access`]?.value), 'a2');
});

test('getState with renew=false that gets a refused state leaves what the context keeps for the person to the next ordinary read', async () => {
  const bad = () => tasselliSuccessResponse({ userId: 'nobody' });
  const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/state': [bad(), bad()] });
  await withContext((context) => {
    signedIn(context);
    context.oidcOutcome = { provider: 'google', purpose: 'login', outcome: 'completed', expiresAt: Date.now() + 60_000 };
    context.elevatedUntil = Date.now() + 60_000;
  });
  const kept = () => withContext((context) => ['oidcOutcome' in context, 'elevatedUntil' in context]);
  const read = await (await send(ceremonies.getState, { url: 'https://app.example/api/state?renew=false' })).json();
  assert.deepEqual([read.status, read.error.code], ['unavailable', 'Bff.InvalidBackendResponse']);
  assert.deepEqual(await kept(), [true, true]);
  await send(ceremonies.getState, {});
  assert.deepEqual(await kept(), [false, false], 'an ordinary read forgets them as before');
});

test('getState with renew=false gives up on a slow host after 10 seconds, and frees the lock of the browser', async () => {
  // setTimeout is swapped by hand: the workers shim has no vi.
  const { setTimeout: realSet, clearTimeout: realClear } = globalThis;
  const timers = new Map<number, { run: () => void; ms: number }>();
  let last = 0;
  globalThis.setTimeout = ((run: () => void, ms = 0) => (timers.set(++last, { run, ms }), last)) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as unknown as typeof clearTimeout;
  try {
    let asked!: () => void;
    const reached = new Promise<void>((resolve) => (asked = resolve));
    const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/state': [() => (asked(), new Promise<Response>(() => {}))] });
    await withContext((context) => signedIn(context));
    const reading = send(ceremonies.getState, { url: 'https://app.example/api/state?renew=false' }).then((response) => response.json());
    await reached;
    const due = [...timers.values()].filter(({ ms }) => ms <= 10_000);
    assert.deepEqual(due.map(({ ms }) => ms), [10_000], 'nothing ends the read earlier');
    due[0]!.run();
    assert.strictEqual((await reading).status, 'unavailable');
    await withContext(() => undefined);
  } finally {
    Object.assign(globalThis, { setTimeout: realSet, clearTimeout: realClear });
  }
});

test('getState with renew=false leaves the outcome of an OIDC flow to the page the flow returned to', async () => {
  const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/state': [tasselliSuccessResponse(tasselliAuthenticationState()), tasselliSuccessResponse(tasselliAuthenticationState())] });
  await withContext((context) => {
    signedIn(context);
    context.oidcOutcome = { provider: 'google', purpose: 'login', outcome: 'completed', expiresAt: Date.now() + 60_000 };
  });
  const read = async (query: string) => (await send(ceremonies.getState, { url: `https://app.example/api/state${query}` })).json();
  assert.notProperty(await read('?renew=false'), 'oidc');
  assert.strictEqual((await read('')).oidc.provider, 'google');
});

test('getState sends one checked tenantId to the host for the access reason, and no other member of the query', async () => {
  const urls: string[] = [];
  const tenantState = (request: Request) => {
    urls.push(new URL(request.url).search);
    return tasselliSuccessResponse(tasselliAuthenticationState({ access: { zone: null, reason: new URL(request.url).search ? 'rule' : null } }));
  };
  const { send, ceremonies, withContext, calls } = setup({ 'GET /auth/identity/state': [tenantState, tenantState, tenantState] });
  await withContext((context) => signedIn(context));
  const read = async (query: string) => {
    const response = await send(ceremonies.getState, { url: `https://app.example/api/state${query}` });
    return { status: response.status, body: await response.json() };
  };
  const tenant = await read('?tenantId=north%20%26%20south%2F%C3%A9&other=1&tenantIds=x');
  assert.strictEqual(tenant.status, 200);
  assert.strictEqual(tenant.body.identity.access.reason, 'rule');
  assert.deepEqual(urls, ['?tenantId=north%20%26%20south%2F%C3%A9'], 'only the tenant id, encoded again');
  assert.strictEqual((await read('?other=1')).body.identity.access.reason, null);
  assert.deepEqual(urls.at(-1), '', 'no tenant, no query');
  assert.strictEqual((await read(`?tenantId=${'x'.repeat(128)}`)).status, 200, 'the longest id passes');
  const before = calls().length;
  for (const query of ['?tenantId=', '?tenantId=a&tenantId=b', '?tenantId=%20%20', '?tenantId=a%0Ab', '?tenantId=a%C2%85b', `?tenantId=${'x'.repeat(129)}`]) {
    const refused = await read(query);
    assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput'], query);
  }
  assert.strictEqual(calls().length, before, 'nothing sent for a refused tenant id');
});

test('a tenant state read and a plain one in the same request do not share an answer', async () => {
  const urls: string[] = [];
  const answer = (request: Request) => {
    urls.push(new URL(request.url).search);
    return tasselliSuccessResponse(tasselliAuthenticationState({ access: { zone: null, reason: new URL(request.url).search ? 'country' : null } }));
  };
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    if (key === 'GET /auth/identity/state') return answer(request);
    throw new Error(`unexpected ${key}`);
  });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [] } });
  const event = requestEvent({ url: 'https://app.example/x' });
  await layer.withContext(event, async (context) => {
    signedIn(context);
    const plain = await session.readState(event, context);
    const tenant = await session.readState(event, context, { tenantId: 't-1' });
    const again = await session.readState(event, context, { tenantId: 't-1' });
    assert.strictEqual(plain.status === 'authenticated' ? plain.identity.access?.reason : 'x', null);
    assert.strictEqual(tenant.status === 'authenticated' ? tenant.identity.access?.reason : 'x', 'country');
    assert.strictEqual(again.status === 'authenticated' ? again.identity.access?.reason : 'x', 'country');
  });
  assert.deepEqual(urls, ['', '?tenantId=t-1'], 'the second tenant read shares the first');
});

test('getState keeps the Kit shape unless the product shapes it', async () => {
  const { send, ceremonies } = setup({});
  const plain = await (await send(ceremonies.getState, {})).json();
  assert.deepEqual(Object.keys(plain).sort(), ['csrf', 'status']);
});

test('a product begin/complete pair holds its challenge server-side, spends it once, and cancel drops it', async () => {
  const table = ceremonyTable({
    enable: [],
    entries: {
      '/device/begin': { kind: 'start', access: 'session', method: 'POST', path: '/device/begin', fields: {}, holds: 'device', answer: ['expiresAt'] },
      '/device/complete': { kind: 'write', access: 'session', method: 'POST', path: '/device/complete', fields: { response: field.text(10) }, uses: 'device', consume: true, input: ({ response }) => ({ code: response }) } as CeremonyEntry,
    },
  });
  const begin = () => tasselliSuccessResponse({ challengeId: 'challenge-1', expiresAt: in5() });
  const { op, withContext, requests, ceremonies, send, csrf } = setup(
    { 'POST /device/begin': [begin(), begin()], 'POST /device/complete': [new Response(null, { status: 204 })], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] },
    { table },
  );
  await withContext((context) => signedIn(context));
  const started = await op('/device/begin', {});
  assert.deepEqual(Object.keys(started.body.value), ['expiresAt'], 'the challenge id stays in the BFF');
  assert.strictEqual((await op('/device/complete', { response: '42' })).status, 200);
  assert.deepEqual(await json(requests[1]!), { code: '42', challengeId: 'challenge-1' });
  assert.deepEqual([(await op('/device/complete', { response: '42' })).body.code], ['Bff.ChallengeExpired'], 'spent once');
  await op('/device/begin', {});
  const cancelled = await send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()! } });
  assert.strictEqual(cancelled.status, 200);
  assert.isUndefined(await withContext((context) => context.enrollment));
});

test('an access refusal keeps the challenge of a factor enrollment, and of a product completion that spends one when nothing read it', async () => {
  const table = ceremonyTable({
    enable: [],
    entries: {
      '/device/begin': { kind: 'start', access: 'session', method: 'POST', path: '/device/begin', fields: {}, holds: 'device', answer: ['expiresAt'] },
      '/device/complete': { kind: 'write', access: 'session', method: 'POST', path: '/device/complete', fields: { response: field.text(10) }, uses: 'device', consume: true } as CeremonyEntry,
      '/device/prove': { kind: 'write', access: 'session', method: 'POST', path: '/device/prove', fields: { response: field.text(10) }, uses: 'device', consume: true, stepUp: 'proof' } as CeremonyEntry,
    },
  });
  for (const [code, status] of [['Authentication.AccessDenied', 403], ['Authentication.AccessPolicyUnavailable', 503]] as const) {
    const own = setup(
      { 'POST /device/begin': [tasselliSuccessResponse({ challengeId: 'challenge-1', expiresAt: in5() })], 'POST /device/complete': [tasselliSessionErrorResponse(code, { status }), new Response(null, { status: 204 })], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] },
      { table },
    );
    await own.withContext((context) => signedIn(context));
    await own.op('/device/begin', {});
    const id = 'device-complete-0001';
    assert.deepEqual([(await own.op('/device/complete', { response: '42' }, { requestId: id })).body.code], [code]);
    assert.strictEqual((await own.op('/device/complete', { response: '42' }, { requestId: id })).status, 200, 'the same completion again');
    assert.strictEqual((await json(own.requests.at(-2)!)).challengeId, 'challenge-1');

    for (const path of ['/device/complete', '/device/prove']) {
      const read = setup({ 'POST /device/begin': [tasselliSuccessResponse({ challengeId: 'challenge-1', expiresAt: in5() })], [`POST ${path}`]: [tasselliErrorResponse(code, { status })], 'GET /auth/identity/state': [stateAnswer()] }, { table });
      await read.withContext((context) => signedIn(context));
      await read.op('/device/begin', {});
      await read.withContext((context) => void (context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') }));
      assert.strictEqual((await read.op(path, { response: '42' })).body.code, code);
      assert.isUndefined(await read.withContext((context) => context.enrollment), `${path}: an answer of the endpoint may follow a read`);
    }

    // A refresh the policy refused before the send: the challenge never went out.
    const unsent = setup({ 'POST /device/begin': [tasselliSuccessResponse({ challengeId: 'challenge-1', expiresAt: in5() })], 'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse(code, { status })], 'GET /auth/identity/state': [stateAnswer()] }, { table });
    await unsent.withContext((context) => signedIn(context));
    await unsent.op('/device/begin', {});
    await unsent.withContext((context) => void (context.cookies[`${prefix}access`]!.expiresAt = Date.now() + 10_000));
    assert.strictEqual((await unsent.op('/device/complete', { response: '42' })).body.code, code);
    assert.strictEqual(await unsent.withContext((context) => context.enrollment?.challengeId), 'challenge-1');

    const totp = setup({ 'POST /auth/identity/factors/totp/enrollment/complete': [tasselliErrorResponse(code, { status })] });
    await totp.withContext((context) => {
      signedIn(context);
      context.enrollment = { kind: 'totp-enrollment', challengeId: 'challenge-2', expiresAt: Date.now() + 60_000 };
    });
    assert.strictEqual((await totp.op('/factors/totp/enrollment/complete', { code: '123456' })).body.code, code);
    assert.strictEqual(await totp.withContext((context) => context.enrollment?.challengeId), 'challenge-2', code);
  }
});

test('anonymous cancel requires the live flow of this context and binding, and drops only its own records', async () => {
  const browser = () => setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': Array.from({ length: 2 }, () => tasselliSuccessResponse(tasselliLoginSecondFactor({ methods: ['passkey'] }))),
    'POST /auth/identity/login/browser/second-factor/passkey': [tasselliSuccessResponse({ challengeId: 'own-challenge', expiresAt: in5() })],
    'POST /auth/identity/login/browser/second-factor/passkey/complete': [new Response(null, { status: 502 })],
  });
  const first = browser();
  const second = browser();
  const start = async (b: typeof first) => (await b.op('/login/password', { login: 'a@b.c', password: 'secret' })).body.state.flow as string;
  const cancel = (b: typeof first, body?: unknown) =>
    b.send(b.ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: {
      origin: 'https://app.example', 'x-app-csrf': b.csrf()!, 'content-type': 'application/json',
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const stale = await start(first);
  const current = await start(first);
  const foreign = await start(second);
  assert.match(current, /^[A-Za-z0-9_-]{43}$/);
  assert.notStrictEqual(current, stale);
  assert.notStrictEqual(current, foreign);
  const held = () => first.withContext((context) => context.pending?.kind);
  assert.strictEqual((await first.op('/login/second-factor/passkey')).status, 200);
  assert.strictEqual((await first.op('/login/second-factor/passkey/complete', { credential: { id: 'credential' } })).status, 502);
  assert.isTrue(await first.withContext((context) => Boolean(context.enrollment && context.loginStep)));
  const beforeCancel = first.calls().length;

  for (const body of [undefined, {}]) {
    const refused = await cancel(first, body);
    assert.deepEqual([refused.status, (await refused.json()).code], [409, 'Bff.FlowRequired']);
    assert.strictEqual(await held(), 'second-factor');
  }
  for (const body of [{ flow: stale }, { flow: foreign }]) {
    assert.strictEqual((await cancel(first, body)).status, 200);
    assert.strictEqual(await held(), 'second-factor');
  }
  for (const body of [{ flow: '' }, { flow: current, binding: current }]) {
    assert.strictEqual((await cancel(first, body)).status, 400);
    assert.strictEqual(await held(), 'second-factor');
  }

  await first.withContext((context) => {
    context.cookies[`${prefix}refresh`] = { value: 'refresh', path: '/' };
  });
  assert.deepEqual(await (await cancel(first, { flow: current })).json(), { state: null });
  assert.strictEqual(await held(), 'second-factor');
  await first.withContext((context) => {
    delete context.cookies[`${prefix}refresh`];
    context.bindingId = 'another-binding';
  });
  assert.deepEqual(await (await cancel(first, { flow: current })).json(), { state: null });
  assert.strictEqual(await held(), 'second-factor');
  const rebound = (await first.state()).flow;
  assert.notStrictEqual(rebound, current);

  await first.withContext((context) => {
    const expiresAt = Date.now() + 60_000;
    context.stepUp = { token: 'proof', expiresAt, binding: null };
  });
  assert.strictEqual((await (await cancel(first, { flow: rebound })).json()).state.status, 'anonymous');
  assert.deepEqual(await first.withContext((context) => [context.pending, context.enrollment, context.loginStep, context.stepUp?.token]), [undefined, undefined, undefined, 'proof']);
  assert.deepEqual(await (await cancel(first, { flow: rebound })).json(), { state: null });
  for (const body of [undefined, {}]) {
    const nothingPending = await cancel(first, body);
    assert.deepEqual([nothingPending.status, (await nothingPending.json()).state.status], [200, 'anonymous']);
  }
  assert.strictEqual(first.calls().length, beforeCancel);
  assert.strictEqual(await second.withContext((context) => context.pending?.kind), 'second-factor');
});

test('a cancel scoped to a session drops nothing under another session or none, and drops everything under its own', async () => {
  const current = '8f0c1e2a-0000-4000-8000-000000000001';
  const stale = '8f0c1e2a-0000-4000-8000-000000000002';
  const { ceremonies, send, withContext, csrf, state, calls } = setup({ 'GET /auth/identity/state': Array.from({ length: 6 }, () => stateAnswer()) });
  await state();
  const hold = (context: Ctx) => {
    signedIn(context);
    context.cookies[`${prefix}oidc.p1`] = { value: 'flow', path: '/' };
    context.pending = { kind: 'oidc', provider: 'google', expiresAt: Date.now() + 60_000, cookies: [`${prefix}oidc.p1`] } as Ctx['pending'];
    context.enrollment = { kind: 'passkey', challengeId: 'challenge-new', expiresAt: Date.now() + 60_000 };
    context.stepUp = { token: 'proof-new', expiresAt: Date.now() + 60_000, binding: null };
  };
  const held = () => withContext((context) => ({ pending: context.pending?.kind, enrollment: context.enrollment?.challengeId, stepUp: context.stepUp?.token, flow: context.cookies[`${prefix}oidc.p1`]?.value }));
  const cancel = (body?: string, type = 'application/json') =>
    send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, ...(body === undefined ? {} : { 'content-type': type }) }, body });
  const kept = { pending: 'oidc', enrollment: 'challenge-new', stepUp: 'proof-new', flow: 'flow' };
  const gone = { pending: undefined, enrollment: undefined, stepUp: undefined, flow: undefined };

  await withContext(hold);
  const binding = (await state()).binding as string;
  const other = await cancel(JSON.stringify({ session: stale, binding }));
  assert.strictEqual(other.status, 200);
  assert.strictEqual((await other.json()).state.identity.session.id, current, 'the answer names the session that is there');
  assert.deepEqual(await held(), kept, 'a stale session ends nothing of the current one');

  for (const [body, type, code] of [
    [JSON.stringify({ session: current }), 'application/json', 'Bff.InvalidInput'],
    [JSON.stringify({ session: stale }), 'application/json', 'Bff.InvalidInput'],
    ['{"session":"8F0C1E2A-0000-4000-8000-000000000002"}', 'application/json', 'Bff.InvalidInput'],
    ['{"session":null}', 'application/json', 'Bff.InvalidInput'],
    ['{"sessionId":"' + stale + '"}', 'application/json', 'Bff.InvalidInput'],
    ['[]', 'application/json', 'Bff.InvalidInput'],
    ['{', 'application/json', 'Bff.InvalidInput'],
    [JSON.stringify({ session: current, binding }), 'text/plain', 'Bff.JsonRequired'],
  ] as const) {
    const refused = await cancel(body, type);
    assert.deepEqual([refused.status, (await refused.json()).code], [code === 'Bff.JsonRequired' ? 415 : 400, code], body);
    assert.deepEqual(await held(), kept, `${body} drops nothing`);
  }

  const own = await cancel(JSON.stringify({ session: current, binding }));
  assert.strictEqual(own.status, 200);
  assert.deepEqual(await held(), gone, 'its own session drops the work');

  await withContext(hold);
  await cancel('{}');
  assert.deepEqual(await held(), gone, 'an unscoped cancel ends the work as before');
  await withContext(hold);
  await cancel();
  assert.deepEqual(await held(), gone, 'a bodyless cancel ends the work as before');

  await withContext((context) => {
    hold(context);
    context.cookies = { [`${prefix}oidc.p1`]: { value: 'flow', path: '/' } };
  });
  await cancel(JSON.stringify({ session: current, binding }));
  assert.deepEqual(await held(), kept, 'without a session nothing is scoped to one');
  // The scoped cancel of the own session answers with the state its check read: the drop sends nothing upstream.
  assert.deepEqual(calls(), Array.from({ length: 5 }, () => 'GET /auth/identity/state'), 'one read gives the binding, one checks each scoped cancel, one answers each unscoped cancel');
});

test('a cancel naming its session and binding drops nothing once the binding changed under the same session', async () => {
  const current = '8f0c1e2a-0000-4000-8000-000000000001';
  const { ceremonies, send, withContext, csrf, state } = setup({ 'GET /auth/identity/state': Array.from({ length: 12 }, () => stateAnswer()) });
  await state();
  const hold = (context: Ctx) => {
    context.enrollment = { kind: 'passkey', challengeId: 'challenge-new', expiresAt: Date.now() + 60_000 };
    context.stepUp = { token: 'proof-new', expiresAt: Date.now() + 60_000, binding: null };
  };
  await withContext((context) => {
    signedIn(context);
    hold(context);
  });
  const held = () => withContext((context) => ({ enrollment: context.enrollment?.challengeId, stepUp: context.stepUp?.token }));
  const cancel = (body: unknown) =>
    send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const kept = { enrollment: 'challenge-new', stepUp: 'proof-new' };
  const gone = { enrollment: undefined, stepUp: undefined };

  const first = await state();
  assert.match(first.binding, /^[A-Za-z0-9_-]{43}$/, 'a signed-in state names its binding');
  assert.strictEqual((await state()).binding, first.binding, 'the same binding reads the same');
  assert.notInclude(JSON.stringify(await withContext((context) => context.receipts ?? [])), first.binding);

  // The backend binding changes under the same session (a new client binding); the context holds new work under it.
  await withContext((context) => {
    context.bindingId = 'binding-after-change';
    hold(context);
  });
  const now = await state();
  assert.strictEqual(now.identity.session.id, current);
  assert.notStrictEqual(now.binding, first.binding, 'a new binding reads differently');
  const stale = await cancel({ session: current, binding: first.binding });
  assert.strictEqual(stale.status, 200);
  assert.strictEqual((await stale.json()).state.binding, now.binding);
  assert.deepEqual(await held(), kept, 'the page that saw the earlier binding ends nothing of the new one');

  for (const body of [{ binding: now.binding }, { session: current, binding: null }, { session: current, binding: 'short' }, { session: current, binding: `${now.binding}x` }, { session: current, binding: now.binding, extra: 1 }]) {
    const refused = await cancel(body);
    assert.deepEqual([refused.status, (await refused.json()).code], [400, 'Bff.InvalidInput'], JSON.stringify(body));
    assert.deepEqual(await held(), kept, `${JSON.stringify(body)} drops nothing`);
  }
  await cancel({ session: '8f0c1e2a-0000-4000-8000-000000000002', binding: now.binding });
  assert.deepEqual(await held(), kept, 'the current binding under another session drops nothing');

  await cancel({ session: current, binding: now.binding });
  assert.deepEqual(await held(), gone, 'the current session and binding drop the work');
});

test('a cancel that names its session without the binding is refused and drops nothing; the current session and binding still cancel', async () => {
  const current = '8f0c1e2a-0000-4000-8000-000000000001';
  const { ceremonies, send, withContext, csrf, state } = setup({ 'GET /auth/identity/state': Array.from({ length: 6 }, () => stateAnswer()) });
  await state();
  await withContext((context) => {
    signedIn(context);
    context.enrollment = { kind: 'passkey', challengeId: 'challenge-own', expiresAt: Date.now() + 60_000 };
    context.stepUp = { token: 'proof-own', expiresAt: Date.now() + 60_000, binding: null };
  });
  const held = () => withContext((context) => ({ enrollment: context.enrollment?.challengeId, stepUp: context.stepUp?.token }));
  const cancel = (body: unknown) =>
    send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { binding } = await state();
  const refused = await cancel({ session: current });
  assert.deepEqual([refused.status, (await refused.json()).code], [400, 'Bff.InvalidInput'], 'the shape of every refused cancel body');
  assert.deepEqual(await held(), { enrollment: 'challenge-own', stepUp: 'proof-own' }, 'the session alone owns nothing');
  const own = await cancel({ session: current, binding });
  assert.strictEqual(own.status, 200);
  assert.deepEqual(await held(), { enrollment: undefined, stepUp: undefined }, 'the current owner still cancels');
});

test('an idempotent ceremony whose value-specific path a product route claims first fails closed and sends nothing', async () => {
  const table = ceremonyTable({
    enable: [],
    entries: { '/notes/edit': { kind: 'write', access: 'session', method: 'POST', path: '/notes/{id}', fields: { id: field.text(10, { pattern: /^[0-9a-z]+$/ }), text: field.text(10) }, retry: 'idempotent' } as CeremonyEntry },
  });
  // Listed first and matching /notes/42 but not the /notes/x a construction-time sample would try.
  const { op, withContext, calls } = setup({ 'POST /notes/42': [tasselliSuccessResponse(null), tasselliSuccessResponse(null)] }, { table, routes: [{ method: 'POST', path: /^\/notes\/[0-9]+$/ }] });
  await withContext((context) => signedIn(context));
  const first = await op('/notes/edit', { id: '42', text: 'a' }, { requestId: 'browser-request-0800' });
  assert.deepEqual([first.status, first.body.code], [503, 'Bff.InvalidConfiguration']);
  const retry = await op('/notes/edit', { id: '42', text: 'a' }, { requestId: 'browser-request-0800' });
  assert.deepEqual([retry.status, retry.body.code], [503, 'Bff.InvalidConfiguration']);
  assert.deepEqual(calls(), [], 'the write never ran, so it cannot run twice');
});

test('shapeState shapes a readable state and leaves an unavailable one in the Kit shape', async () => {
  const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/state': [stateAnswer(), new Response(null, { status: 500 })] }, { shapeState: () => ({ body: { shaped: true } }) });
  await withContext((context) => signedIn(context));
  assert.deepEqual(await (await send(ceremonies.getState, {})).json(), { shaped: true });
  const unavailable = await (await send(ceremonies.getState, {})).json();
  assert.strictEqual(unavailable.status, 'unavailable');
  assert.notProperty(unavailable, 'shaped');
});

test('getState answers a real 502 for a state the Kit refuses, even with shapeState, and 200 for other unavailable states', async () => {
  const upper = tasselliTestUserId.toUpperCase();
  const refused = [
    ['canonical', tasselliAuthenticationState(), 200],
    ['version 1', tasselliAuthenticationState({ version: 1 }), 502],
    ['upper-case subject', tasselliAuthenticationState({ userId: upper }), 502],
    ['null actor', tasselliAuthenticationState({ actor: null }), 502],
    ['malformed actor', tasselliAuthenticationState({ actor: { userId: 'someone' } }), 502],
    ['refused snapshot', tasselliAuthenticationState({ product: { owner: 'other' } }), 502],
  ] as const;
  let shaped = 0;
  for (const [name, value, status] of refused) {
    const { send, ceremonies, withContext } = setup(
      { 'GET /auth/identity/state': [tasselliSuccessResponse(value)] },
      { shapeState: () => ((shaped += 1), { body: { shaped: true } }), stateCheck: (identity) => (identity.product as { owner?: string } | null)?.owner !== 'other' },
    );
    await withContext((context) => {
      signedIn(context);
      context.oidcOutcome = { provider: 'google', purpose: 'login', outcome: 'completed', expiresAt: Date.now() + 60_000 };
    });
    const before = shaped;
    const response = await send(ceremonies.getState, {});
    const body = await response.json();
    assert.strictEqual(response.status, status, name);
    assert.strictEqual(shaped - before, status === 200 ? 1 : 0, `${name}: the shaper runs only for a readable state`);
    assert.strictEqual(response.headers.get('cache-control'), 'private, no-store', name);
    if (status === 200) {
      assert.deepEqual(body, { shaped: true }, name);
      continue;
    }
    assert.deepEqual(Object.keys(body).filter((key) => key !== 'traceId').sort(), ['code', 'csrf', 'error', 'source', 'status'], name);
    assert.deepEqual([body.status, body.error, body.code, body.source], ['unavailable', { code: 'Bff.InvalidBackendResponse', status: 502 }, 'Bff.InvalidBackendResponse', 'bff'], name);
    assert.match(body.csrf, /^[A-Za-z0-9_-]{43}$/, name);
    assert.notInclude(JSON.stringify(body), tasselliTestUserId.slice(0, 8), name);
    assert.notInclude(JSON.stringify(body), upper.slice(0, 8), name);
    assert.notProperty(body, 'oidc', name);
  }

  // Other unavailable states keep their documented 200 answer.
  const limited = new Response(JSON.stringify({ code: 'Backend.RateLimited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '7' } });
  const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/state': [limited, new Response(null, { status: 503 }), () => Promise.reject(new TypeError('down'))] }, { shapeState: () => ({ body: { shaped: true } }) });
  await withContext((context) => signedIn(context));
  for (const [code, status] of [['Backend.RateLimited', 429], ['Backend.RequestFailed', 503], ['Bff.BackendUnavailable', 503]] as const) {
    const response = await send(ceremonies.getState, {});
    const body = await response.json();
    assert.strictEqual(response.status, 200, code);
    assert.deepEqual([body.status, body.error.code, body.error.status], ['unavailable', code, status]);
  }
});

const bothProviders = defineBffConfig(() => ({ ...settings, providers: ['google', 'microsoft'] }), { sealedContext: true });
const bothTable = () =>
  ceremonyTable({
    entries: {
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
      '/oidc/microsoft/begin': oidcBegin({ provider: 'microsoft', path: '/auth/oidc/microsoft/begin' }),
    },
  });
const flowBegin = (provider: 'google' | 'microsoft', id: string) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  // Distinct Set-Cookie lines, as the host writes them.
  headers.append('set-cookie', tasselliCookie(`.AspNetCore.Correlation.${id}`, 'c', { path: '/' }));
  headers.append('set-cookie', tasselliCookie(`__Host-tasselli.oidc.${id}`, 'i', { maxAge: 300 }));
  return new Response(JSON.stringify({ authorizationUrl: provider === 'google' ? authorizeUrl : 'https://login.microsoftonline.com/t/oauth2/v2.0/authorize?state=m' }), { headers });
};

test('a second OIDC flow drops the first one\'s cookies, and a callback of the first finds no flow and calls nothing', async () => {
  const { op, send, ceremonies, state, calls, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/oidc/google/begin': [flowBegin('google', 'g1')],
      'POST /auth/oidc/microsoft/begin': [flowBegin('microsoft', 'm1')],
      'GET /auth/oidc/callback/microsoft': [new Response(null, { status: 302, headers: { location: '/login/oidc', 'set-cookie': tasselliCookieDeletion('__Host-tasselli.oidc.m1') } })],
    },
    { table: bothTable(), config: bothProviders, registry: providerRegistry([google(), microsoft()]) },
  );
  await op('/oidc/google/begin');
  assert.sameMembers(await withContext((context) => context.pending?.cookies as string[]), ['.AspNetCore.Correlation.g1', '__Host-tasselli.oidc.g1']);
  await op('/oidc/microsoft/begin');
  const jar = await withContext((context) => Object.keys(context.cookies));
  assert.notInclude(jar, '.AspNetCore.Correlation.g1');
  assert.notInclude(jar, '__Host-tasselli.oidc.g1');
  assert.include(jar, '.AspNetCore.Correlation.m1');
  const stale = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  assert.strictEqual(stale.status, 303);
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired');
  assert.notInclude(calls(), 'GET /auth/oidc/callback/google');
  await send(ceremonies.oidcCallback('microsoft'), { url: 'https://app.example/auth/oidc/callback/microsoft?code=c&state=m' });
  assert.isUndefined((await state()).flowError);
  const after = await withContext((context) => ({ pending: context.pending, names: Object.keys(context.cookies).filter((name) => !name.startsWith(prefix)) }));
  assert.deepEqual(after, { pending: undefined, names: [] }, 'a finished flow leaves none of its cookies');
  // A replayed callback of the finished flow reaches no backend.
  await send(ceremonies.oidcCallback('microsoft'), { url: 'https://app.example/auth/oidc/callback/microsoft?code=c&state=m' });
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired');
  assert.strictEqual(calls().filter((call) => call.includes('/callback/')).length, 1);
});

test('a denied consent or a state mismatch keeps the flow for a retry or a cancel; cancel and expiry take its cookies', async () => {
  const { op, send, ceremonies, state, csrf, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [flowBegin('google', 'g1'), flowBegin('google', 'g2')],
    'GET /auth/oidc/callback/google': [tasselliErrorResponse('Authentication.ExternalRejected', { status: 400 }), tasselliErrorResponse('Authentication.ExternalRejected', { status: 400 })],
  });
  await op('/oidc/google/begin');
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?error=access_denied&state=y' });
  assert.strictEqual((await state()).flowError, 'Authentication.ExternalRejected');
  const flow = (await state()).flow;
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=forged' });
  assert.include(await withContext((context) => Object.keys(context.cookies)), '__Host-tasselli.oidc.g1', 'a request anyone can send does not end the flow');
  await withContext((context) => {
    context.cookies['__Host-tasselli.oidc.other'] = { value: 'another bridge cookie', path: '/' };
  });
  await send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow }) });
  assert.deepEqual(await withContext((context) => [context.oidcOutcome, context.flowError, Boolean(context.cookies['__Host-tasselli.oidc.other'])]), [undefined, undefined, true]);
  assert.deepEqual(await withContext((context) => [context.pending, Object.keys(context.cookies).filter((name) => name !== `${prefix}client` && name !== '__Host-tasselli.oidc.other')]), [undefined, []]);
  await op('/oidc/google/begin');
  await withContext((context) => void (context.pending!.expiresAt = Date.now() - 1));
  assert.deepEqual(await withContext((context) => [context.pending, Object.keys(context.cookies).filter((name) => name !== `${prefix}client` && name !== '__Host-tasselli.oidc.other')]), [undefined, []]);
});

test('an oidc-begin entry may return to its own page: a link started in the settings comes back there', async () => {
  const table = ceremonyTable({
    entries: {
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
      '/oidc/microsoft/link': oidcBegin({ provider: 'microsoft', path: '/auth/oidc/microsoft/link', access: 'session', returnPath: '/settings/security' }),
    },
  });
  const { op, send, ceremonies, withContext } = setup(
    {
      'POST /auth/oidc/microsoft/link': [flowBegin('microsoft', 'm1')],
      'GET /auth/oidc/callback/microsoft': [new Response(null, { status: 302, headers: { location: '/settings/security' } })],
    },
    { table, config: bothProviders, registry: providerRegistry([google(), microsoft()]) },
  );
  await withContext((context) => signedIn(context));
  await op('/oidc/microsoft/link');
  const back = await send(ceremonies.oidcCallback('microsoft'), { url: 'https://app.example/auth/oidc/callback/microsoft?code=c&state=m' });
  assert.strictEqual(back.headers.get('location'), '/settings/security');
  const stray = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  assert.strictEqual(stray.headers.get('location'), '/login/oidc', 'a callback without its flow lands on the configured page');
  assert.throws(() => ceremonyTable({ entries: { '/oidc/x/begin': oidcBegin({ provider: 'google', path: '/x', returnPath: 'https://evil.example/' }) } }), TypeError);
});

test('a password sign-in or a second-factor answer ends an OIDC flow in progress together with its bridge cookies', async () => {
  for (const answer of [signedInAnswer(), tasselliSuccessResponse(tasselliLoginSecondFactor())]) {
    const { op, withContext } = setup({
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/oidc/google/begin': [flowBegin('google', 'g1')],
      'POST /auth/identity/login/browser/password': [answer],
      'GET /auth/identity/state': [stateAnswer()],
    });
    await op('/oidc/google/begin');
    await op('/login/password', { login: 'a@b.c', password: 'secret' });
    const jar = await withContext((context) => ({ names: Object.keys(context.cookies), pending: context.pending?.kind }));
    assert.notInclude(jar.names, '.AspNetCore.Correlation.g1');
    assert.notInclude(jar.names, '__Host-tasselli.oidc.g1');
    assert.notStrictEqual(jar.pending, 'oidc');
  }
});

test('flow tracking follows a configured cookie set', async () => {
  const strategy = sealedContext({ cookies: [...tasselliBridgeCookies, /^__Host-app-bridge\.[a-z0-9]+$/] });
  const begin = () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.append('set-cookie', tasselliCookie('__Host-app-bridge.one', 'b', { maxAge: 300 }));
    return new Response(JSON.stringify({ authorizationUrl: authorizeUrl }), { headers });
  };
  const { op, withContext, send, ceremonies, csrf, state } = setup({ 'GET /auth/session/browser/context': [contextAnswer()], 'POST /auth/oidc/google/begin': [begin()] }, { strategy });
  await op('/oidc/google/begin');
  const flow = (await state()).flow;
  assert.deepEqual(await withContext((context) => context.pending?.cookies), ['__Host-app-bridge.one']);
  const cancel = (scope: string) => send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow: scope }) });
  await withContext((context) => { context.flowError = 'Bff.FlowExpired'; });
  await cancel('x'.repeat(43));
  assert.include(await withContext((context) => Object.keys(context.cookies)), '__Host-app-bridge.one');
  await cancel(flow);
  assert.notInclude(await withContext((context) => Object.keys(context.cookies)), '__Host-app-bridge.one');
  assert.strictEqual(await withContext((context) => context.flowError), 'Bff.FlowExpired', 'an unrelated error stays held');
});

test('a link flow reports its own outcome once, and its failure never reaches the login page as flowError', async () => {
  const table = ceremonyTable({
    entries: {
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
      '/oidc/microsoft/link': oidcBegin({ provider: 'microsoft', path: '/auth/oidc/microsoft/link', access: 'session', purpose: 'link', returnPath: '/settings/security' }),
    },
  });
  const { op, send, ceremonies, withContext } = setup(
    {
      'POST /auth/oidc/microsoft/link': [flowBegin('microsoft', 'm1'), flowBegin('microsoft', 'm2')],
      'GET /auth/oidc/callback/microsoft': [new Response(null, { status: 302, headers: { location: '/settings/security' } }), tasselliErrorResponse('Authentication.ExternalRejected', { status: 401 })],
      'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
    },
    { table, config: bothProviders, registry: providerRegistry([google(), microsoft()]) },
  );
  const read = async () => (await send(ceremonies.getState, {})).json();
  await withContext((context) => signedIn(context));
  await op('/oidc/microsoft/link');
  await send(ceremonies.oidcCallback('microsoft'), { url: 'https://app.example/auth/oidc/callback/microsoft?code=c&state=m' });
  const done = await read();
  assert.deepEqual(done.oidc, { provider: 'microsoft', purpose: 'link', outcome: 'completed' });
  assert.notProperty(await read(), 'oidc', 'read once');
  await op('/oidc/microsoft/link');
  await send(ceremonies.oidcCallback('microsoft'), { url: 'https://app.example/auth/oidc/callback/microsoft?code=c&state=m' });
  const failed = await read();
  assert.deepEqual(failed.oidc, { provider: 'microsoft', purpose: 'link', outcome: 'rejected', code: 'Authentication.ExternalRejected' });
  assert.notProperty(failed, 'flowError', 'the login page reads nothing of a failed link');
});

test('a login flow keeps flowError and adds its outcome; a callback without a flow leaves no outcome', async () => {
  const { op, send, ceremonies } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [flowBegin('google', 'g1')],
    'GET /auth/oidc/callback/google': [tasselliErrorResponse('Authentication.ExternalRejected', { status: 401 })],
  });
  const read = async () => (await send(ceremonies.getState, {})).json();
  await op('/oidc/google/begin');
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  const failed = await read();
  assert.deepEqual([failed.flowError, failed.oidc], ['Authentication.ExternalRejected', { provider: 'google', purpose: 'login', outcome: 'rejected', code: 'Authentication.ExternalRejected' }]);
  const { send: other, ceremonies: second } = setup({});
  await other(second.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  assert.notProperty(await (await other(second.getState, {})).json(), 'oidc', 'a forged callback cannot set an outcome');
  assert.throws(() => ceremonyTable({ entries: { '/oidc/x/link': oidcBegin({ provider: 'google', path: '/x', purpose: 'link' }) } }), TypeError, /session/);
});

// The own return address of a runtime provider (RFC 0031): the segment names the address the answer arrived on, and the
// host compares it with the one of the provider in the state.
const ownAddress = '0a1b2c3d'.repeat(8);
const ownPath = `/auth/external/return/${ownAddress}`;
const ownUrl = `https://app.example${ownPath}`;
const ownRedirect = () => new Response(null, { status: 302, headers: { location: '/login/oidc' } });

test('an own return address is forwarded as it arrived, by query and by form_post, with the cookies of its flow', async () => {
  const begun = () => withCookies({ authorizationUrl: githubUrl }, [tasselliCookie('.AspNetCore.Correlation.o1', 'c', { path: ownPath, sameSite: 'None' })]);
  const { op, send, ceremonies, state, calls, requests, jar, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/external/github/begin': [begun(), begun()],
      [`GET ${ownPath}`]: [ownRedirect()],
      [`POST ${ownPath}`]: [ownRedirect()],
    },
    { table: runtimeTable(), config: withRuntime, registry: runtimeRegistry },
  );
  const own = ceremonies.oidcOwnCallback();

  // Under a public path base, which the host never sees.
  await op('/oidc/github/begin');
  const query = await send(own, { url: `https://app.example/api${ownPath}?code=c1&state=s1` });
  assert.deepEqual([query.status, query.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(requests.at(-1)!.url.replace(/^https:\/\/[^/]+/, ''), `${ownPath}?code=c1&state=s1`);
  assert.include(requests.at(-1)!.headers.get('cookie') ?? '', '.AspNetCore.Correlation.o1=c', 'a cookie scoped to the own address goes with it');
  assert.isUndefined(await withContext((context) => context.pending));
  assert.deepEqual((await state()).oidc, { provider: 'github', purpose: 'login', outcome: 'completed' });

  await op('/oidc/github/begin');
  const form = await send(own, { url: ownUrl, body: 'code=c2&state=s2', ...formPostFrom('https://github.com') });
  assert.deepEqual([form.status, form.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(await requests.at(-1)!.text(), 'code=c2&state=s2');
  assert.isFalse(jar.has(flowName));
  assert.isUndefined((await state()).flowError);
  assert.deepEqual(calls().filter((call) => call.includes('/auth/external/')), [`GET ${ownPath}`, `POST ${ownPath}`]);
});

test('an answer on the address of another provider, or on the shared one, reaches the host where it arrived', async () => {
  const other = 'f'.repeat(64);
  const refused = () => tasselliErrorResponse('Authentication.ExternalRejected', { status: 401 });
  const { op, send, ceremonies, state, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/external/github/begin': [Response.json({ authorizationUrl: githubUrl })],
      [`GET /auth/external/return/${other}`]: [refused()],
      'GET /auth/external/callback': [refused()],
      [`GET ${ownPath}`]: [ownRedirect()],
    },
    { table: runtimeTable(), config: withRuntime, registry: runtimeRegistry },
  );
  await op('/oidc/github/begin');
  for (const [handler, path] of [[ceremonies.oidcOwnCallback(), `/auth/external/return/${other}`], [ceremonies.oidcCallback(), '/auth/external/callback']] as const) {
    await send(handler, { url: `https://app.example${path}?code=c&state=s` });
    assert.strictEqual(calls().at(-1), `GET ${path}`);
    const failed = await state();
    assert.deepEqual([failed.flowError, failed.oidc?.outcome], ['Authentication.ExternalRejected', 'rejected'], path);
  }
  await send(ceremonies.oidcOwnCallback(), { url: `${ownUrl}?code=c&state=s` });
  assert.deepEqual((await state()).oidc, { provider: 'github', purpose: 'login', outcome: 'completed' }, 'a refusal leaves the flow for the real answer');
});

test('a segment of another form makes no call, opens no context and keeps the flow', async () => {
  const store = memoryContextStore();
  let reads = 0;
  const counted = { ...store, read: (...from: Parameters<typeof store.read>) => (reads++, store.read(...from)) };
  const { op, send, ceremonies, state, calls, browser, jar, writes } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/external/github/begin': [Response.json({ authorizationUrl: githubUrl })],
      [`GET ${ownPath}`]: [ownRedirect()],
    },
    { table: runtimeTable(), config: withRuntime, registry: runtimeRegistry, store: counted },
  );
  // SvelteKit decodes the route parameter: it holds a valid address while the path of the request does not.
  const own = (event: any) => ceremonies.oidcOwnCallback()(Object.assign(event, { params: { address: ownAddress } })) as Promise<Response>;
  const segments = {
    encoded: ownAddress.replace('a', '%61'),
    'encoded twice': ownAddress.replace('a', '%2561'),
    'upper case': ownAddress.toUpperCase(),
    '63 characters': ownAddress.slice(1),
    '65 characters': `${ownAddress}0`,
    'not hexadecimal': `g${ownAddress.slice(1)}`,
    'a final slash': `${ownAddress}/`,
    'an encoded slash': `x%2F${ownAddress}`,
    'a path base inside': `api%2Fauth%2Fexternal%2Freturn%2F${ownAddress}`,
    'an own address below another path': `../callback/${ownAddress}`,
    'an encoded route': `../%72eturn/${ownAddress}`,
    'a repeated segment': `${ownAddress},${ownAddress}`,
    'an encoded line feed': `${ownAddress}%0A`,
    'a parameter': `${ownAddress};x=1`,
    'dot segments': `${ownAddress}/..`,
    'a further segment': `${ownAddress}/callback`,
    none: '',
  };
  const answers = [
    (segment: string) => ({ url: `https://app.example/auth/external/return/${segment}?code=c&state=s` }),
    (segment: string) => ({ url: `https://app.example/auth/external/return/${segment}`, body: 'code=c&state=s', ...formPostFrom('https://github.com') }),
  ];
  const refuseAll = async () => {
    const before = reads;
    for (const [label, segment] of Object.entries(segments)) {
      for (const answer of answers) {
        const back = await send(own, answer(segment));
        assert.deepEqual([back.status, back.headers.get('location'), writes()], [303, '/login/oidc', []], label);
      }
    }
    assert.strictEqual(reads, before, 'the store was not read');
  };
  await refuseAll();
  assert.strictEqual(store.records.size, 0, 'no context was created');

  await op('/oidc/github/begin');
  const name = await recordName(browser()!);
  const { version } = store.records.get(name)!;
  const flow = jar.get(flowName)!.value;
  await refuseAll();
  assert.strictEqual(store.records.get(name)!.version, version, 'the context was not written');
  assert.strictEqual(jar.get(flowName)!.value, flow);
  const untouched = await state();
  assert.notProperty(untouched, 'flowError');
  assert.notProperty(untouched, 'oidc');
  assert.deepEqual(calls(), ['GET /auth/session/browser/context', 'POST /product/external/github/begin']);

  await send(own, { url: `${ownUrl}?code=c&state=s` });
  assert.deepEqual((await state()).oidc, { provider: 'github', purpose: 'login', outcome: 'completed' }, 'the flow still takes its real answer');
});

test('a form_post on an own address needs the flow cookie and the origin of its provider', async () => {
  const { op, send, ceremonies, state, calls, jar, store, writes } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/external/github/begin': [Response.json({ authorizationUrl: githubUrl })],
      [`POST ${ownPath}`]: [ownRedirect()],
    },
    { table: runtimeTable(), config: withRuntime, registry: runtimeRegistry },
  );
  const post = (origin = 'https://github.com') => send(ceremonies.oidcOwnCallback(), { url: ownUrl, body: 'code=c&state=s', ...formPostFrom(origin) });
  assert.strictEqual((await post()).headers.get('location'), '/login/oidc');
  assert.deepEqual([store.records.size, writes()], [0, []], 'without a cookie nothing is opened');

  await op('/oidc/github/begin');
  const real = jar.get(flowName)!;
  jar.set(flowName, { value: 'g'.repeat(100), sameSite: 'none' });
  await post();
  jar.set(flowName, real);
  // Google is registered, and trusted by SvelteKit, but does not return to the fixed callback.
  for (const origin of ['https://accounts.google.com', 'https://evil.example', 'null']) await post(origin);
  assert.isFalse(calls().includes(`POST ${ownPath}`));
  assert.notProperty(await state(), 'flowError');
  await post();
  assert.isTrue(calls().includes(`POST ${ownPath}`));
  assert.deepEqual((await state()).oidc, { provider: 'github', purpose: 'login', outcome: 'completed' });
});

test('the own address serves the providers of the fixed callback alone', async () => {
  const table = runtimeTable();
  const admits = (path: string, of = table) => of.routes.filter((route) => route.path.test(path)).map((route) => [route.method, route.redirect]);
  assert.deepEqual(admits(ownPath), [['GET', true], ['POST', true]]);
  for (const path of [ownPath.slice(0, -1), `${ownPath}0`, `${ownPath}/`, `/api${ownPath}`, ownPath.toUpperCase(), `/auth/external/callback/${ownAddress}`, '/auth/external/return/github']) assert.deepEqual(admits(path), [], path);
  assert.deepEqual(admits(ownPath, googleTable()), [], 'a table without a fixed callback calls no own address');
  assert.throws(() => setup({}).ceremonies.oidcOwnCallback(), TypeError, /fixed OIDC callback/);

  const { op, send, ceremonies, state, calls } = setup(
    { 'GET /auth/session/browser/context': [contextAnswer()], 'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })] },
    { table, config: withRuntime, registry: runtimeRegistry },
  );
  await op('/oidc/google/begin');
  await send(ceremonies.oidcOwnCallback(), { url: `${ownUrl}?code=c&state=s` });
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired');
  assert.isFalse(calls().includes(`GET ${ownPath}`));
});

// The test of a provider an administrator configured (Tasselli 0.40): github is in the registry and not among the
// configured providers, as before it is offered to people.
const testResult = '__Host-tasselli.external.test';
const testRoute = '/settings/sign-in/github/test';
const testCallback = 'https://app.example/auth/external/callback';
const testTable = (test: { stepUp?: 'proof' } = {}) =>
  ceremonyTable({
    entries: {
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }),
      '/oidc/google/link': oidcBegin({ provider: 'google', path: '/auth/oidc/google/link', access: 'session', purpose: 'link', returnPath: '/settings/security' }),
      '/oidc/github/begin': oidcBegin({ provider: 'github', path: '/product/external/github/begin', callbackPath: '/auth/external/callback' }),
      '/oidc/github/link': oidcBegin({ provider: 'github', path: '/product/external/github/link', access: 'session', purpose: 'link', returnPath: '/settings/security', callbackPath: '/auth/external/callback' }),
      '/oidc/github/reauth': oidcBegin({ provider: 'github', path: '/product/external/github/reauth', access: 'session', purpose: 'reauthenticate', returnPath: '/settings/security', callbackPath: '/auth/external/callback' }),
      '/oidc/github/test': oidcBegin({ provider: 'github', path: testRoute, access: 'session', purpose: 'test', returnPath: '/settings/sign-in', callbackPath: '/auth/external/callback', ...test }),
    },
  });
// Every begin drops the result of the test before, and one that fails may have set the cookies of its flow already.
const testBegun = (id: string, body: unknown = { authorizationUrl: githubUrl }, status = 200) => {
  const headers = new Headers({ 'content-type': 'application/json' });
  headers.append('set-cookie', tasselliCookieDeletion(testResult));
  for (const name of [`correlation.${id}`, id]) headers.append('set-cookie', tasselliCookie(`__Host-tasselli.external.${name}`, 'f', { maxAge: 300, sameSite: 'None' }));
  return new Response(JSON.stringify(body), { status, headers });
};
const testFinished = (result: string) =>
  new Response(null, { status: 302, headers: { location: '/settings/sign-in', 'set-cookie': tasselliCookie(testResult, result, { maxAge: 300 }) } });

function testing(routes: Record<string, Handler[]>, options: Parameters<typeof setup>[1] = {}) {
  const person = tasselliAuthenticationState();
  const harness = setup(
    { 'GET /auth/identity/state': Array.from({ length: 20 }, () => tasselliSuccessResponse(person)), ...routes },
    { table: testTable(), registry: runtimeRegistry, routes: [{ method: 'GET', path: /^\/settings\/sign-in\/github\/test$/ }], ...options },
  );
  const callback = (init: Partial<Parameters<typeof harness.send>[1]> = {}) => harness.send(harness.ceremonies.oidcCallback(), { url: `${testCallback}?code=c&state=s`, ...init });
  const read = async () => (await harness.send(harness.ceremonies.getState, {})).json();
  const held = () => harness.withContext((context) => structuredClone(context));
  const flowNames = async () => Object.keys((await held()).cookies).filter((name) => name.startsWith('__Host-tasselli.'));
  const called = (path: string) => harness.calls().filter((call) => call.endsWith(` ${path}`)).length;
  // An administrator with a held proof and an elevation, and what no end of a test may change.
  const until = Date.now() + 60_000;
  // A state read takes the elevation from the host, so it is set again after one.
  const elevated = () => harness.withContext((context) => void (context.elevatedUntil = until));
  const proven = async () => {
    await harness.withContext((context) => {
      signedIn(context);
      context.stepUp = { token: 'proof-1', expiresAt: until, binding: (context.bindingId ??= 'binding-t') };
    });
    await elevated();
  };
  const kept = async () => {
    const { bindingId, backendCsrf, stepUp, elevatedUntil, cookies } = await held();
    return { browser: harness.browser(), bindingId, backendCsrf, stepUp, elevatedUntil, credentials: Object.entries(cookies).filter(([name]) => name.startsWith(prefix)) };
  };
  return { ...harness, callback, read, held, flowNames, called, proven, elevated, kept };
}

for (const [method, init] of [
  ['GET', {}],
  ['POST', { url: testCallback, body: 'code=c&state=s', ...formPostFrom('https://github.com') }],
] as const) {
  test(`a test of a provider that is not offered yet comes back by ${method} and changes nothing of the session`, async () => {
    const seen: UpstreamObservation[] = [];
    const { op, send, ceremonies, withContext, callback, read, held, called, jar } = testing(
      { [`POST ${testRoute}`]: [testBegun('t1')], [`${method} /auth/external/callback`]: [testFinished('result-1')] },
      { observe: (observation) => void seen.push(observation) },
    );
    await withContext((context) => {
      signedIn(context);
      context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
    });
    const person = await read();
    const begin = await op('/oidc/github/test');
    assert.deepEqual([begin.status, begin.body], [200, { state: null, value: { navigate: '/api/oidc/navigate' } }]);
    assert.strictEqual((await send(ceremonies.navigate, {})).headers.get('location'), githubUrl);

    await withContext((context) => void (context.elevatedUntil = Date.now() + 60_000));
    const { pending, cookies: jarBefore, ...before } = await held();
    assert.strictEqual(pending?.purpose, 'test');
    for (const name of ['bindingId', 'backendCsrf', 'stepUp', 'elevatedUntil'] as const) assert.isDefined(before[name], name);
    const back = await callback(init);
    assert.deepEqual([back.status, back.headers.get('location')], [303, '/settings/sign-in']);
    const { oidcOutcome, cookies: jarAfter, ...after } = await held();
    assert.deepEqual(after, before, 'the binding, the token, the held proof and the elevation; no flow and no flowError');
    assert.strictEqual(oidcOutcome?.purpose, 'test');
    const { [testResult]: result, ...others } = jarAfter;
    assert.deepEqual(others, Object.fromEntries(Object.entries(jarBefore).filter(([name]) => name.startsWith(prefix))), 'the credentials stay and the cookies of the flow are gone');
    assert.strictEqual(result?.value, 'result-1');
    assert.approximately(result!.expiresAt!, Date.now() + 300_000, 5_000);

    assert.isNull(back.headers.get('set-cookie'));
    assert.deepEqual([...jar.keys()], [], 'the browser gets the context cookie only');
    assert.deepEqual(await read(), { ...person, oidc: { provider: 'github', purpose: 'test', outcome: 'completed' } });
    assert.deepEqual(await read(), person, 'the outcome is read once');
    assert.isFalse(seen.some((observation) => observation.operation === 'sign_in'));
    assert.isTrue(seen.some((observation) => observation.method === method && observation.status === 302), 'the callback was observed');

    for (const use of ['begin', 'link', 'reauth']) {
      const refused = await op(`/oidc/github/${use}`);
      assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ProviderUnavailable'], use);
      assert.strictEqual(called(`/product/external/github/${use}`), 0, `a tested provider is still not used: ${use}`);
    }
  });
}

for (const [use, path, purpose, page] of [
  ['link', '/product/external/github/link', 'link', '/settings/security'],
  ['reauth', '/product/external/github/reauth', 'reauthenticate', '/settings/security'],
  ['test', testRoute, 'test', '/settings/sign-in'],
] as const) {
  test(`a flow to ${purpose} comes back on an own address, and a refusal is its own outcome`, async () => {
    const { op, send, ceremonies, withContext, read, called } = testing(
      {
        [`POST ${path}`]: [Response.json({ authorizationUrl: githubUrl })],
        [`GET ${ownPath}`]: [tasselliErrorResponse('Authentication.ExternalRejected', { status: 401 }), new Response(null, { status: 302, headers: { location: page } })],
      },
      { config: withRuntime },
    );
    await withContext(signedIn);
    assert.strictEqual((await op(`/oidc/github/${use}`)).status, 200);
    for (const outcome of [{ outcome: 'rejected', code: 'Authentication.ExternalRejected' }, { outcome: 'completed' }]) {
      const back = await send(ceremonies.oidcOwnCallback(), { url: `${ownUrl}?code=c&state=s` });
      assert.deepEqual([back.status, back.headers.get('location')], [303, page]);
      const state = await read();
      assert.deepEqual(state.oidc, { provider: 'github', purpose, ...outcome });
      assert.notProperty(state, 'flowError');
    }
    assert.strictEqual(called(ownPath), 2);
  });
}

test('a test needs its provider in the registry, which decides where the browser may go', () => {
  assert.throws(() => setup({}, { table: testTable() }), TypeError, /github is not registered/);
});

test('the result of a test goes with each read until the next test or its end, and a later link or sign-in leaves it', async () => {
  const answers = () => Array.from({ length: 8 }, () => Response.json({ failure: null }));
  const { op, send, ceremonies, session, withContext, callback, held, requests } = testing({
    [`POST ${testRoute}`]: [testBegun('t1'), testBegun('t2')],
    [`GET ${testRoute}`]: answers(),
    'GET /auth/external/callback': [testFinished('result-1'), testFinished('result-2')],
    'POST /auth/oidc/google/link': [flowBegin('google', 'l1')],
    'GET /auth/oidc/callback/google': [new Response(null, { status: 302, headers: { location: '/settings/security' } }), backAtHost()],
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [flowBegin('google', 'g1')],
    'POST /auth/identity/login/browser/oidc/complete': [() => spent(signedInAnswer())],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null)],
  });
  // The product's own read of the result, from a load of the page.
  const sent = async () => {
    await withContext((context, event) => session.authenticatedUpstream(event, context, testRoute));
    return /__Host-tasselli\.external\.test=([^;]*)/.exec(requests.at(-1)!.headers.get('cookie') ?? '')?.[1];
  };
  await withContext((context) => signedIn(context));
  await op('/oidc/github/test');
  await callback();
  assert.deepEqual([await sent(), await sent()], ['result-1', 'result-1'], 'a reload reads it again');

  await op('/oidc/github/test');
  assert.isUndefined(await sent(), 'the next begin ends the earlier result');
  assert.notProperty(await held(), 'oidcOutcome', 'and its unread outcome');
  await callback();
  assert.strictEqual(await sent(), 'result-2');

  const google = () => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  await withContext((context) => {
    context.cookies['__Host-tasselli.external.t3'] = { value: 'f', path: '/' };
    context.pending = { kind: 'oidc', provider: 'github', purpose: 'test', navigation: githubUrl, cookies: ['__Host-tasselli.external.t3'], expiresAt: Date.now() + 60_000 };
  });
  await op('/oidc/google/link');
  assert.notProperty((await held()).cookies, '__Host-tasselli.external.t3', 'a new flow takes the cookies of the one before with it');
  await google();
  assert.strictEqual(await sent(), 'result-2', 'a link leaves it');

  await withContext((context) => {
    for (const name of Object.keys(context.cookies)) if (name.startsWith(prefix)) delete context.cookies[name];
  });
  await op('/oidc/google/begin');
  await google();
  assert.strictEqual((await op('/login/oidc/complete')).body.state.status, 'authenticated');
  assert.strictEqual(await sent(), 'result-2', 'a sign-in leaves it');

  const result = (await held()).cookies[testResult]!;
  await withContext((context) => void (context.cookies[testResult]!.expiresAt = Date.now() - 1));
  assert.isUndefined(await sent(), 'past its lifetime it goes nowhere');
  await withContext((context) => void (context.cookies[testResult] = result));
  assert.strictEqual((await op('/session/sign-out')).status, 200);
  assert.notProperty((await held()).cookies, testResult, 'a sign-out drops it');
});

test('a test begins with the address of a redirect or of an envelope, as every begin', async () => {
  for (const response of [
    new Response('{"detail":"moved"}', { status: 302, headers: { location: githubUrl, 'content-type': 'application/json' } }),
    tasselliSuccessResponse({ authorizationUrl: githubUrl }),
  ]) {
    const { op, send, ceremonies, withContext } = testing({ [`POST ${testRoute}`]: [response] });
    await withContext((context) => signedIn(context));
    assert.deepEqual((await op('/oidc/github/test')).body, { state: null, value: { navigate: '/api/oidc/navigate' } });
    assert.strictEqual((await send(ceremonies.navigate, {})).headers.get('location'), githubUrl);
  }
});

test('a test the host cannot begin answers the page with the object of the host and keeps no flow', async () => {
  const reason = { failure: 'discovery', email: null, methods: [] };
  for (const [label, status, body, stepUp] of [
    ['the 422 of the guide', 422, reason, undefined],
    ['a 422 after a held proof', 422, reason, 'proof'],
    ['a 422 with a code', 422, { code: 'Settings.TestFailed', ...reason }, undefined],
    ['200', 200, reason, undefined],
    ['201', 201, reason, undefined],
    ['200 with an empty address', 200, { authorizationUrl: null, failed: reason }, undefined],
    ['200 with an empty address in an envelope', 200, { isSuccess: true, value: { authorizationUrl: null } }, undefined],
  ] as const) {
    const { op, send, ceremonies, state, withContext, callback, held, flowNames, called, requests, proven, elevated, kept } = testing({ [`POST ${testRoute}`]: [testBegun('t1', body, status)] }, { table: testTable(stepUp ? { stepUp } : {}) });
    await proven();
    await state();
    await elevated();
    const before = await kept();
    await withContext((context) => {
      context.cookies[testResult] = { value: 'earlier', path: '/' };
      context.cookies['__Host-tasselli.oidc.l1'] = { value: 'i', path: '/' };
      context.pending = { kind: 'oidc', provider: 'google', purpose: 'link', navigation: authorizeUrl, cookies: ['__Host-tasselli.oidc.l1'], expiresAt: Date.now() + 60_000 };
      context.oidcOutcome = { provider: 'github', purpose: 'test', outcome: 'completed', expiresAt: Date.now() + 60_000 };
    });
    const answer = await op('/oidc/github/test');
    assert.deepEqual([answer.status, answer.body], [200, { state: null, value: body }], label);
    if (!stepUp) assert.deepEqual(await kept(), before, label);
    assert.strictEqual(requests.find((request) => new URL(request.url).pathname === testRoute)!.headers.get('x-tasselli-step-up'), stepUp ? 'proof-1' : null, label);
    const { pending, oidcOutcome } = await held();
    assert.isUndefined(pending, label);
    assert.isUndefined(oidcOutcome, `${label}: the unread outcome of the earlier test goes with its result`);
    assert.deepEqual(await flowNames(), [], `${label}: no cookie of a flow, this one or the one before, and no earlier result`);
    assert.strictEqual((await send(ceremonies.navigate, {})).headers.get('location'), '/login/oidc', label);
    await callback();
    assert.strictEqual(called('/auth/external/callback'), 0, label);
  }
});

test('any other answer to the begin of a test is an error, as for every begin', async () => {
  const cases: [string, Response, string, number][] = [
    ['400 with an object', testBegun('t1', { failure: 'other' }, 400), 'Backend.RequestFailed', 400],
    ['403 with an object', testBegun('t1', { code: 'Settings.Forbidden', failure: 'other' }, 403), 'Settings.Forbidden', 403],
    ['503 with an object', testBegun('t1', { failure: 'other' }, 503), 'Backend.RequestFailed', 503],
    ['422 with an array', testBegun('t1', [], 422), 'Backend.RequestFailed', 422],
    ['422 with no body', new Response(null, { status: 422 }), 'Backend.RequestFailed', 422],
    ['422 with no body, after a refused token', Response.json({ code: 'Authentication.CsrfRejected' }, { status: 403 }), 'Backend.RequestFailed', 422],
    ['422 with an address', testBegun('t1', { authorizationUrl: githubUrl }, 422), 'Bff.InvalidBackendResponse', 502],
    ['201 with an address', testBegun('t1', { authorizationUrl: githubUrl }, 201), 'Bff.InvalidBackendResponse', 502],
    ['an address of another host', testBegun('t1', { authorizationUrl: 'https://evil.example/authorize' }), 'Bff.InvalidBackendResponse', 502],
    ['200 with an array', testBegun('t1', []), 'Bff.InvalidBackendResponse', 502],
    ['204', new Response(null, { status: 204 }), 'Bff.InvalidBackendResponse', 502],
    ['200 with navigate', testBegun('t1', { failure: 'other', navigate: 'https://evil.example' }), 'Bff.InvalidBackendResponse', 502],
    ['422 with navigate', testBegun('t1', { failure: 'other', navigate: null }, 422), 'Bff.InvalidBackendResponse', 502],
  ];
  for (const [label, response, code, status] of cases) {
    const { op, withContext, held, flowNames } = testing({ [`POST ${testRoute}`]: [response, new Response(null, { status: 422 })], 'GET /auth/session/browser/context': [contextAnswer()] });
    await withContext((context) => signedIn(context));
    const answer = await op('/oidc/github/test');
    assert.deepEqual([answer.status, answer.body.code], [status, code], label);
    assert.notInclude(JSON.stringify(answer.body), 'https://', label);
    assert.isUndefined((await held()).pending, label);
    if (label.endsWith('navigate')) assert.deepEqual(await flowNames(), [], label);
  }
  const { op, withContext, held } = testing({ [`POST ${testRoute}`]: [testBegun('t1', { code: 'Authentication.InvalidProof' }, 422)] }, { table: testTable({ stepUp: 'proof' }) });
  await withContext((context) => signedIn(context));
  const asked = await op('/oidc/github/test');
  assert.deepEqual([asked.status, asked.body.code], [409, 'Bff.StepUpRequired'], 'a refused proof asks for another one');
  assert.isUndefined((await held()).pending);

  const link = testing({ 'POST /auth/oidc/google/link': [Response.json({ failure: 'other' }, { status: 422 }), Response.json({ failure: 'other' })] });
  await link.withContext((context) => signedIn(context));
  for (const expected of [[422, 'Backend.RequestFailed'], [502, 'Bff.InvalidBackendResponse']]) {
    const refused = await link.op('/oidc/google/link');
    assert.deepEqual([refused.status, refused.body.code], expected, 'only the begin of a test answers with an object of the host');
  }
});

test('a begin whose address the registry refuses leaves no cookie behind, so a good one still begins', async () => {
  const elsewhere = (id: string) => testBegun(id, { authorizationUrl: 'https://evil.example/authorize' });
  const { op, withContext, flowNames } = testing({ [`POST ${testRoute}`]: [...Array.from({ length: 20 }, (_, index) => elsewhere(`r${index}`)), testBegun('t1')], 'POST /auth/oidc/google/link': [elsewhere('l1')] });
  await withContext((context) => signedIn(context));
  for (let index = 0; index < 20; index += 1) assert.strictEqual((await op('/oidc/github/test')).status, 502);
  assert.strictEqual((await op('/oidc/google/link')).status, 502);
  assert.deepEqual(await flowNames(), []);
  assert.strictEqual((await op('/oidc/github/test')).status, 200);
});

test('a refused callback of a test keeps its flow, and a finished one loaded again reaches no backend', async () => {
  const { op, callback, read, held, called, proven, elevated, kept } = testing({
    [`POST ${testRoute}`]: [testBegun('t1')],
    'GET /auth/external/callback': [...[401, 403].map((status) => Response.json({ code: 'Authentication.ExternalRejected' }, { status })), testFinished('result-1')],
  });
  await proven();
  const before = await kept();
  await op('/oidc/github/test');
  assert.deepEqual(await kept(), before, 'begun');
  for (const status of [401, 403]) {
    await elevated();
    assert.strictEqual((await callback()).headers.get('location'), '/settings/sign-in');
    assert.deepEqual(await kept(), before, `refused, ${status}`);
    const refused = await read();
    assert.deepEqual(refused.oidc, { provider: 'github', purpose: 'test', outcome: 'rejected', code: 'Authentication.ExternalRejected' }, `${status}`);
    assert.deepEqual([refused.status, refused.flowError], ['authenticated', undefined], `${status}`);
    assert.strictEqual((await held()).pending?.purpose, 'test', `${status}`);
  }
  await callback();
  assert.strictEqual((await read()).oidc.outcome, 'completed');
  await elevated();
  await callback();
  assert.strictEqual(called('/auth/external/callback'), 3);
  assert.deepEqual(await kept(), before, 'loaded again');
  assert.notProperty(await read(), 'oidc');
  assert.strictEqual((await held()).cookies[testResult]?.value, 'result-1');
});

// A product bridge: prepare hands out a continuation, begin takes it, the callback returns to the product's page, and
// resume, an external registration and its completion carry the continuation the BFF holds.
const bridgeContinuation = 'cont_'.padEnd(43, 'x');
const bridgeTable = () =>
  ceremonyTable({
    enable: [],
    entries: {
      '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/identity/oidc/google/begin', prepare: { path: '/identity/oidc/google/prepare' } }),
      '/oidc/resume': oidcResume({ path: '/identity/oidc/resume' }),
      '/oidc/registration': { kind: 'write', access: 'anonymous', method: 'POST', path: '/identity/oidc/registration', fields: { username: field.text(64) }, flowContinuation: 'continuation', envelope: false },
      '/oidc/registration/complete': { kind: 'login', access: 'anonymous', method: 'POST', path: '/identity/oidc/registration/complete', fields: { token: field.text(12) }, requestId: 'step', flowContinuation: 'continuation' },
    },
  });
const bridgeBegin = () => {
  const headers = new Headers({ location: authorizeUrl });
  headers.append('set-cookie', tasselliCookie('.AspNetCore.Correlation.b1', 'c', { path: '/' }));
  headers.append('set-cookie', tasselliCookie('__Host-tasselli.oidc.b1', 'i', { maxAge: 300 }));
  return new Response(null, { status: 302, headers });
};
const bridgeCallback = () => {
  const headers = new Headers({ location: '/identity/oidc/return' });
  headers.append('set-cookie', tasselliCookieDeletion('__Host-tasselli.oidc.b1'));
  headers.append('set-cookie', tasselliCookie('__Host-tasselli.external.b1', 'e', { maxAge: 600 }));
  return new Response(null, { status: 302, headers });
};

test('a product bridge keeps its continuation server-side through prepare, begin, callback, resume, registration and completion', async () => {
  const { op, send, ceremonies, requests, calls, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/oidc/google/prepare': [Response.json({ continuation: bridgeContinuation })],
      'POST /identity/oidc/google/begin': [bridgeBegin()],
      'GET /auth/oidc/callback/google': [bridgeCallback()],
      'POST /identity/oidc/resume': [Response.json({ status: 'registration-required' })],
      'POST /identity/oidc/registration': [new Response(null, { status: 202 })],
      'POST /identity/oidc/registration/complete': [signedInAnswer()],
      'GET /auth/identity/state': [stateAnswer()],
    },
    { table: bridgeTable() },
  );
  const begin = await op('/oidc/google/begin');
  assert.deepEqual(begin.body, { state: null, value: { navigate: '/api/oidc/navigate' } });
  assert.notInclude(JSON.stringify(begin.body), bridgeContinuation);
  assert.deepEqual(await json(requests[1]!), {}, 'prepare');
  assert.deepEqual(await json(requests[2]!), { token: bridgeContinuation }, 'begin carries the held continuation');

  const early = await op('/oidc/resume');
  assert.deepEqual([early.status, early.body.code], [409, 'Bff.FlowExpired'], 'no resume before the provider returned');
  assert.notInclude(calls(), 'POST /identity/oidc/resume');

  const back = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc']);
  const flow = await withContext((context) => structuredClone(context.pending));
  assert.deepEqual([flow?.phase, flow?.cookies], ['returned', ['__Host-tasselli.external.b1']], 'spent correlation cookies leave; the callback cookies stay with the flow');
  const jar = await withContext((context) => Object.keys(context.cookies));
  assert.notInclude(jar, '.AspNetCore.Correlation.b1');
  assert.include(jar, '__Host-tasselli.external.b1');
  const read = await (await send(ceremonies.getState, {})).json();
  assert.deepEqual(read.oidc, { provider: 'google', purpose: 'login', outcome: 'completed', next: 'resume' });
  assert.notInclude(JSON.stringify(read), bridgeContinuation);

  const resumed = await op('/oidc/resume');
  assert.deepEqual([resumed.status, resumed.body.value], [200, { status: 'registration-required' }]);
  const resumeBody = await json(requests.find((request) => new URL(request.url).pathname === '/identity/oidc/resume')!);
  assert.deepEqual(Object.keys(resumeBody).sort(), ['requestId', 'token']);
  assert.strictEqual(resumeBody.token, bridgeContinuation);
  assert.match(resumeBody.requestId, /^[A-Za-z0-9_-]{20,}$/);
  assert.strictEqual(await withContext((context) => context.pending?.phase), 'registration');

  const registration = await op('/oidc/registration', { username: 'person' });
  assert.strictEqual(registration.status, 200);
  assert.deepEqual(await json(requests.find((request) => new URL(request.url).pathname === '/identity/oidc/registration')!), { username: 'person', continuation: bridgeContinuation });
  const complete = await op('/oidc/registration/complete', { token: '123456' });
  assert.strictEqual(complete.status, 200, JSON.stringify(complete.body));
  assert.strictEqual(complete.body.state.status, 'authenticated');
  const finish = await json(requests.find((request) => new URL(request.url).pathname === '/identity/oidc/registration/complete')!);
  assert.deepEqual([finish.token, finish.continuation, typeof finish.requestId], ['123456', bridgeContinuation, 'string']);
  assert.isUndefined(await withContext((context) => context.pending), 'the sign-in ended the flow');
  assert.notInclude(await withContext((context) => Object.keys(context.cookies)), '__Host-tasselli.external.b1', 'and its cookies');
  assert.deepEqual([(await op('/oidc/resume')).body.code], ['Bff.FlowExpired'], 'spent');
});

test('a bridge flow refuses another binding, ends on a refused resume, answers only a status and holds a proof', async () => {
  const flowTo = async (answers: Handler[]) => {
    const harness = setup(
      {
        'GET /auth/session/browser/context': [contextAnswer()],
        'POST /identity/oidc/google/prepare': [tasselliSuccessResponse({ continuation: bridgeContinuation })],
        'POST /identity/oidc/google/begin': [bridgeBegin()],
        'GET /auth/oidc/callback/google': [bridgeCallback()],
        'POST /identity/oidc/resume': answers,
        'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
      },
      { table: bridgeTable() },
    );
    await harness.op('/oidc/google/begin');
    await harness.send(harness.ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
    return harness;
  };

  const moved = await flowTo([]);
  // A new backend binding (a new client cookie) renews the binding id the flow was issued under.
  await moved.withContext((context) => void (context.bindingId = 'binding-renewed-000000000000000000000'));
  const refused = await moved.op('/oidc/resume');
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.BindingChanged']);
  assert.notInclude(moved.calls(), 'POST /identity/oidc/resume');
  assert.isUndefined(await moved.withContext((context) => context.pending));

  const denied = await flowTo([tasselliErrorResponse('Authentication.InvalidProof', { status: 400 })]);
  assert.deepEqual([(await denied.op('/oidc/resume')).status], [400]);
  assert.isUndefined(await denied.withContext((context) => context.pending), 'a refused resume ends the flow');

  const linked = await flowTo([Response.json({ status: 'linked', userId: tasselliTestUserId, secret: 'x' })]);
  const answer = await linked.op('/oidc/resume');
  assert.deepEqual(answer.body.value, { status: 'linked' }, 'nothing but the status');
  assert.isUndefined(await linked.withContext((context) => context.pending));

  const proof = 'proof-'.padEnd(40, 'p');
  const reauth = await flowTo([Response.json({ status: 'reauthenticated', proof: { token: proof, expiresAt: in5() } })]);
  await reauth.withContext((context) => signedIn(context));
  const reauthenticated = await reauth.op('/oidc/resume');
  assert.deepEqual(reauthenticated.body.value, { status: 'reauthenticated' });
  assert.notInclude(JSON.stringify(reauthenticated.body), proof);
  assert.strictEqual(await reauth.withContext((context) => context.stepUp?.token), proof, 'the proof is held server-side');

  const malformed = await flowTo([Response.json({ status: 'Linked<script>' })]);
  assert.deepEqual([(await malformed.op('/oidc/resume')).status], [502]);
});

test('bridge entries are checked at construction', () => {
  const bad: [string, CeremonyEntry][] = [
    ['prepare on a write', { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, prepare: { path: '/p' } }],
    ['prepare with a parameter', oidcBegin({ provider: 'google', path: '/b', prepare: { path: '/p/{id}' } })],
    ['flowContinuation on a session write', { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, flowContinuation: 'continuation' }],
    ['flowContinuation over a browser field', { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: { token: field.text(10) }, flowContinuation: 'token' }],
    ['flowContinuation as a kit field', { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, flowContinuation: 'requestId' }],
    ['resume without a continuation', { ...oidcResume({ path: '/r' }), flowContinuation: undefined }],
    ['resume with an answer list', { ...oidcResume({ path: '/r' }), answer: ['status'] }],
  ];
  for (const [name, value] of bad) assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': value } }), TypeError, undefined, name);
  assert.ok(ceremonyTable({ enable: [], entries: { '/b': oidcBegin({ provider: 'google', path: '/b', prepare: { path: '/p', member: 'token', field: 'code' } }) } }).routes.some((route) => route.path.test('/p')));
});

test('a bulk write declares errorUserId, and its refusal names the canonical person to the browser', async () => {
  const person = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
  const table = ceremonyTable({ enable: [], entries: { '/roles/assign': { kind: 'write', access: 'session', method: 'POST', path: '/roles/assignments', fields: { roleId: field.text(40) }, errorUserId: true } } });
  assert.isTrue(table.routes.some((route) => route.errorUserId === true));
  const refusal = () => new Response(JSON.stringify({ code: 'Roles.VersionConflict', userId: person, name: 'Jane' }), { status: 409, headers: { 'content-type': 'application/json' } });
  const { op, withContext } = setup({ 'POST /roles/assignments': [refusal()] }, { table });
  await withContext((context) => signedIn(context));
  const answer = await op('/roles/assign', { roleId: 'r1' });
  assert.deepEqual([answer.status, answer.body.code, answer.body.userId], [409, 'Roles.VersionConflict', person]);
  assert.notProperty(answer.body, 'name');
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, errorUserId: true, refusal: 'Authentication.InvalidProof' } } }), TypeError);
});

test('a signed-in bridge sends the held step-up proof with its prepare call and none with its begin', async () => {
  const table = ceremonyTable({
    enable: [],
    entries: { '/oidc/google/link': oidcBegin({ provider: 'google', path: '/identity/oidc/google/begin', access: 'session', purpose: 'link', stepUp: 'proof', prepare: { path: '/identity/oidc/google/link' } }) },
  });
  const { op, withContext, requests } = setup({ 'POST /identity/oidc/google/link': [Response.json({ continuation: bridgeContinuation })], 'POST /identity/oidc/google/begin': [bridgeBegin()] }, { table });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-link-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-l') };
  });
  const begin = await op('/oidc/google/link');
  assert.strictEqual(begin.status, 200, JSON.stringify(begin.body));
  const prepare = requests.find((request) => new URL(request.url).pathname === '/identity/oidc/google/link')!;
  const start = requests.find((request) => new URL(request.url).pathname === '/identity/oidc/google/begin')!;
  assert.strictEqual(prepare.headers.get('x-tasselli-step-up'), 'proof-link-1', 'the assurance is checked where the continuation is issued');
  assert.isNull(start.headers.get('x-tasselli-step-up'), 'the begin spends no proof');
  assert.deepEqual(await json(start), { token: bridgeContinuation });
});

test('a forged callback after a bridge flow came back reaches no backend and keeps its outcome and flowError', async () => {
  const { op, send, ceremonies, calls, withContext } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/oidc/google/prepare': [Response.json({ continuation: bridgeContinuation })],
      'POST /identity/oidc/google/begin': [bridgeBegin()],
      'GET /auth/oidc/callback/google': [bridgeCallback()],
    },
    { table: bridgeTable() },
  );
  await op('/oidc/google/begin');
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  const callbacks = () => calls().filter((line) => line === 'GET /auth/oidc/callback/google').length;
  assert.strictEqual(callbacks(), 1);
  const forged = await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=forged&state=z' });
  assert.strictEqual(forged.status, 303);
  assert.strictEqual(callbacks(), 1, 'the forged code is never sent');
  const held = await withContext((context) => structuredClone({ outcome: context.oidcOutcome, flowError: context.flowError, phase: context.pending?.phase }));
  assert.deepEqual([held.outcome?.outcome, held.outcome?.next, held.flowError, held.phase], ['completed', 'resume', undefined, 'returned']);
});

test('bridge cookies the prepare answer sets belong to the flow and leave with it', async () => {
  const prepared = () => {
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.append('set-cookie', tasselliCookie('__Host-tasselli.oidc.p1', 'intent', { maxAge: 300 }));
    return new Response(JSON.stringify({ continuation: bridgeContinuation }), { headers });
  };
  const { op, send, ceremonies, withContext, csrf, state } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/oidc/google/prepare': [prepared()],
      'POST /identity/oidc/google/begin': [bridgeBegin()],
      'GET /auth/identity/state': [],
    },
    { table: bridgeTable() },
  );
  await op('/oidc/google/begin');
  const flow = (await state()).flow;
  assert.include(await withContext((context) => context.pending?.cookies as string[]), '__Host-tasselli.oidc.p1');
  const cancelled = await send(ceremonies.cancel, { method: 'POST', url: 'https://app.example/api/cancel', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow }) });
  assert.strictEqual(cancelled.status, 200);
  assert.notInclude(await withContext((context) => Object.keys(context.cookies)), '__Host-tasselli.oidc.p1', 'cancel took it with the flow');
});

test('a bridge runs in order: no registration before the resume asked for one, and no second resume during registration', async () => {
  const { op, send, ceremonies, calls } = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /identity/oidc/google/prepare': [Response.json({ continuation: bridgeContinuation })],
      'POST /identity/oidc/google/begin': [bridgeBegin()],
      'GET /auth/oidc/callback/google': [bridgeCallback()],
      'POST /identity/oidc/resume': [Response.json({ status: 'registration-required' })],
      'POST /identity/oidc/registration': [new Response(null, { status: 202 })],
    },
    { table: bridgeTable() },
  );
  await op('/oidc/google/begin');
  await send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  for (const [path, body] of [['/oidc/registration', { username: 'early' }], ['/oidc/registration/complete', { token: '123456' }]] as const) {
    const early = await op(path, body);
    assert.deepEqual([early.status, early.body.code], [409, 'Bff.FlowExpired'], path);
  }
  assert.notInclude(calls().join(), '/identity/oidc/registration', 'nothing was sent before the resume');
  assert.strictEqual((await op('/oidc/resume')).body.value.status, 'registration-required');
  assert.deepEqual([(await op('/oidc/resume')).body.code], ['Bff.FlowExpired'], 'the resume ran once');
  assert.strictEqual((await op('/oidc/registration', { username: 'person' })).status, 200);
});

// A bridge flow for Google or Microsoft brought to its resume, which answers `body`.
const providerTable = (provider: 'google' | 'microsoft') =>
  ceremonyTable({
    enable: [],
    entries: {
      [`/oidc/${provider}/begin`]: oidcBegin({ provider, path: `/identity/oidc/${provider}/begin`, prepare: { path: `/identity/oidc/${provider}/prepare` } }),
      '/oidc/resume': oidcResume({ path: '/identity/oidc/resume' }),
    },
  });
const resumeWith = async (provider: 'google' | 'microsoft', body: unknown) => {
  const begin = () => {
    const headers = new Headers({ location: provider === 'google' ? authorizeUrl : 'https://login.microsoftonline.com/t/oauth2/v2.0/authorize?state=m' });
    headers.append('set-cookie', tasselliCookie(`.AspNetCore.Correlation.${provider}`, 'c', { path: '/' }));
    return new Response(null, { status: 302, headers });
  };
  const harness = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      [`POST /identity/oidc/${provider}/prepare`]: [Response.json({ continuation: bridgeContinuation })],
      [`POST /identity/oidc/${provider}/begin`]: [begin()],
      [`GET /auth/oidc/callback/${provider}`]: [new Response(null, { status: 302, headers: { location: '/identity/oidc/return' } })],
      'POST /identity/oidc/resume': [Response.json(body)],
    },
    { table: providerTable(provider), config: bothProviders, registry: providerRegistry([google(), microsoft()]) },
  );
  await harness.op(`/oidc/${provider}/begin`);
  await harness.send(harness.ceremonies.oidcCallback(provider), { url: `https://app.example/auth/oidc/callback/${provider}?code=c&state=y` });
  const answer = await harness.op('/oidc/resume');
  return { answer, phase: await harness.withContext((context) => context.pending?.phase), held: await harness.withContext((context) => context.stepUp) };
};

test('a registration-required resume with an absent or null proof reaches registration for Google and Microsoft; any other proof stays strict', async () => {
  for (const provider of ['google', 'microsoft'] as const) {
    for (const body of [{ status: 'registration-required', proof: null }, { status: 'registration-required' }]) {
      const { answer, phase, held } = await resumeWith(provider, body);
      assert.strictEqual(answer.status, 200, `${provider} ${JSON.stringify(body)} ${JSON.stringify(answer.body)}`);
      assert.deepEqual(answer.body.value, { status: 'registration-required' }, 'the same safe projection');
      assert.notProperty(answer.body.value, 'proof');
      assert.strictEqual(phase, 'registration', provider);
      assert.isUndefined(held, 'nothing is held for an empty proof');
    }
  }
  // Negatives: a present proof that is malformed, and a proof-required outcome without one, fail closed.
  for (const body of [
    { status: 'registration-required', proof: 42 },
    { status: 'registration-required', proof: { token: 'bad proof with spaces' } },
    { status: 'registration-required', proof: '' },
    { status: 'reauthenticated' },
    { status: 'reauthenticated', proof: null },
    { status: 'reauthenticated', proof: { token: 42 } },
    // A registration is not a verification: even a well-formed proof it names is refused, never held.
    { status: 'registration-required', proof: 'proof-'.padEnd(40, 'r') },
    { status: 'registration-required', proof: { token: 'proof-'.padEnd(40, 'r'), expiresAt: in5() } },
    // Outside the proof statuses a present proof is still checked strictly.
    { status: 'linked', proof: 'bad proof with spaces' },
    { status: 'linked', proof: 42 },
  ]) {
    const { answer, phase } = await resumeWith('google', body);
    assert.deepEqual([answer.status, answer.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(body));
    assert.notStrictEqual(phase, 'registration', JSON.stringify(body));
  }
  const valid = await resumeWith('microsoft', { status: 'reauthenticated', proof: 'proof-'.padEnd(40, 'q') });
  assert.deepEqual([valid.answer.status, valid.answer.body.value], [200, { status: 'reauthenticated' }]);
  assert.strictEqual(valid.held?.token, 'proof-'.padEnd(40, 'q'), 'a valid proof stays server-side');
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/r': oidcResume({ path: '/r', proofStatuses: ['registration-required'] }) } }), TypeError);
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/w': { kind: 'write', access: 'session', method: 'POST', path: '/w', fields: {}, proofStatuses: ['x'] } } }), TypeError);
});

test('a linked resume naming a null proof answers its status for Google and Microsoft, as a saved link must', async () => {
  // A null proof reads as absent outside the proof statuses: a link the product saved answers its status, for both providers.
  for (const provider of ['google', 'microsoft'] as const) {
    for (const body of [{ status: 'linked', proof: null }, { status: 'linked' }]) {
      const { answer, phase, held } = await resumeWith(provider, body);
      assert.deepEqual([answer.status, answer.body.value], [200, { status: 'linked' }], `${provider} ${JSON.stringify(body)} ${JSON.stringify(answer.body)}`);
      assert.isUndefined(phase, 'a link ends the flow');
      assert.isUndefined(held);
    }
  }
});

// The four factor writes that spend a held step-up proof, with a success answer and the browser body of each.
const factorWrites = [
  { path: '/factors/totp/enrollment', upstream: 'POST /auth/identity/factors/totp/enrollment', body: { name: 'Phone' }, method: 'POST', ok: () => tasselliSuccessResponse({ challengeId: 'ch-t', sharedSecret: 'SECRETBASE32', provisioningUri: 'otpauth://totp/x', expiresAt: in5() }) },
  { path: '/factors/passkeys/enrollment', upstream: 'POST /auth/identity/factors/passkeys/enrollment', body: {}, method: 'POST', ok: () => tasselliSuccessResponse({ challengeId: 'ch-p', publicKey: { challenge: 'c' }, expiresAt: in5() }) },
  { path: '/factors/remove', upstream: 'DELETE /auth/identity/factors/f-1', body: { factorId: 'f-1' }, method: 'DELETE', ok: () => new Response(null, { status: 204 }) },
  { path: '/factors/recovery-codes', upstream: 'POST /auth/identity/factors/recovery-codes', body: {}, method: 'POST', ok: () => tasselliSuccessResponse({ codes: ['aaaa-bbbb'] }) },
] as const;
const keepingInvalidProof = () => ceremonyTable({ entries: Object.fromEntries(factorWrites.map(({ path }) => [path, { ...tasselliCeremonies[path]!, keepInvalidProof: true }])) });
const holdProof = (token: string) => (context: Ctx) => {
  signedIn(context);
  context.stepUp = { token, expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
};

test('a factor write that keeps the invalid-proof refusal answers its 400 for the proof it sent, drops the proof, and a retry needs a fresh step-up', async () => {
  for (const write of factorWrites) {
    const { op, withContext, calls, requests } = setup(
      { [write.upstream]: [tasselliErrorResponse('Authentication.InvalidProof', { status: 400 }), tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })] },
      { table: keepingInvalidProof() },
    );
    await withContext(holdProof('proof-refused'));
    const refused = await op(write.path, write.body, { method: write.method, requestId: 'browser-request-0300' });
    assert.deepEqual([refused.status, refused.body.code, refused.body.source], [400, 'Authentication.InvalidProof', 'backend'], write.path);
    assert.isUndefined(await withContext((context) => context.stepUp), `${write.path}: the refused proof is dropped`);
    assert.deepEqual(await withContext((context) => (context.receipts ?? []).map((item) => item.id)), [], `${write.path}: the refusal leaves no receipt`);
    const retry = await op(write.path, write.body, { method: write.method, requestId: 'browser-request-0300' });
    assert.deepEqual([retry.status, retry.body.code], [409, 'Bff.StepUpRequired'], `${write.path}: the retry asks for a fresh step-up`);
    assert.deepEqual(calls(), [write.upstream, write.upstream], write.path);
    assert.strictEqual(requests[0]!.headers.get('x-tasselli-step-up'), 'proof-refused', write.path);
    assert.isNull(requests[1]!.headers.get('x-tasselli-step-up'), `${write.path}: the refused proof is never sent again`);
  }
});

test('without keepInvalidProof a factor write answers a refused proof with 409 StepUpRequired, as before', async () => {
  for (const write of factorWrites) {
    const { op, withContext, calls } = setup({ [write.upstream]: [tasselliErrorResponse('Authentication.InvalidProof', { status: 400 })] }, { table: ceremonyTable() });
    await withContext(holdProof('proof-refused'));
    const refused = await op(write.path, write.body, { method: write.method });
    assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], write.path);
    assert.isUndefined(await withContext((context) => context.stepUp), write.path);
    assert.deepEqual(calls(), [write.upstream], write.path);
  }
});

test('a factor write that keeps the invalid-proof refusal still succeeds with its proof, and a write without one takes the fresh step-up path', async () => {
  for (const write of factorWrites) {
    const { op, withContext, requests } = setup(
      {
        [write.upstream]: [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 }), write.ok()],
        'POST /auth/identity/step-up/totp': [tasselliSuccessResponse({ challengeId: 'ch-9', expiresAt: in5() })],
        'POST /auth/identity/step-up/totp/complete': [tasselliSuccessResponse({ proof: 'proof-fresh', assurance: 'multiFactor', expiresAt: in5() })],
        'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer()],
      },
      { table: keepingInvalidProof() },
    );
    await withContext(signedIn);
    const first = await op(write.path, write.body, { method: write.method });
    assert.deepEqual([first.status, first.body.code], [409, 'Bff.StepUpRequired'], `${write.path}: no proof held, a step-up is needed`);
    assert.isNull(requests[0]!.headers.get('x-tasselli-step-up'));
    await op('/step-up/totp');
    assert.strictEqual((await op('/step-up/totp/complete', { code: '123456' })).status, 200);
    const done = await op(write.path, write.body, { method: write.method });
    assert.strictEqual(done.status, 200, write.path);
    const sent = requests.filter((request) => `${request.method} ${new URL(request.url).pathname}` === write.upstream);
    assert.deepEqual(sent.map((request) => request.headers.get('x-tasselli-step-up')), [null, 'proof-fresh'], write.path);
    assert.isTrue(await withContext((context) => context.stepUp?.used), `${write.path}: the proof is spent once`);
  }
});

const stepUpAlternatives = () =>
  ceremonyTable({
    entries: {
      '/step-up/totp/complete': { ...tasselliCeremonies['/step-up/totp/complete']!, alternatives: ['step-up-passkey'] },
      '/step-up/passkey/complete': { ...tasselliCeremonies['/step-up/passkey/complete']!, alternatives: ['step-up-totp'] },
    },
  });
const stepUpModes = [
  {
    held: 'totp',
    begin: '/step-up/totp',
    upstreamBegin: 'POST /auth/identity/step-up/totp',
    beginAnswer: () => tasselliSuccessResponse({ challengeId: 'ch-totp', expiresAt: in5() }),
    own: { path: '/step-up/totp/complete', body: { code: '123456' }, upstream: 'POST /auth/identity/step-up/totp/complete' },
    other: { path: '/step-up/passkey/complete', body: { credential: { id: 'c' } } },
  },
  {
    held: 'passkey',
    begin: '/step-up/passkey',
    upstreamBegin: 'POST /auth/identity/step-up/passkey',
    beginAnswer: () => tasselliSuccessResponse({ challengeId: 'ch-passkey', publicKey: { challenge: 'c' }, expiresAt: in5() }),
    own: { path: '/step-up/passkey/complete', body: { credential: { id: 'c' } }, upstream: 'POST /auth/identity/step-up/passkey/complete' },
    other: { path: '/step-up/totp/complete', body: { code: '123456' } },
  },
] as const;

test('a step-up completion of the other method on a live held challenge answers 400 ChallengeMethodMismatch, sends nothing and keeps the challenge for its own method', async () => {
  for (const mode of stepUpModes) {
    const { op, withContext, calls, requests } = setup(
      {
        [mode.upstreamBegin]: [mode.beginAnswer()],
        [mode.own.upstream]: [tasselliSuccessResponse({ proof: `proof-${mode.held}`, assurance: 'multiFactor', expiresAt: in5() })],
        'GET /auth/identity/state': [stateAnswer()],
      },
      { table: stepUpAlternatives() },
    );
    await withContext(signedIn);
    await op(mode.begin);
    const held = await withContext((context) => ({ ...context.enrollment }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const wrong = await op(mode.other.path, mode.other.body, { requestId: 'browser-request-0400' });
      assert.deepEqual([wrong.status, wrong.body.code], [400, 'Bff.ChallengeMethodMismatch'], `${mode.held} held, attempt ${attempt}`);
    }
    assert.deepEqual(await withContext((context) => ({ ...context.enrollment })), held, `${mode.held}: the held challenge is untouched`);
    assert.deepEqual(await withContext((context) => (context.receipts ?? []).filter((item) => item.id === 'browser-request-0400')), [], 'no receipt for a refused method');
    assert.deepEqual(calls(), [mode.upstreamBegin], `${mode.held}: nothing reached the backend`);
    const own = await op(mode.own.path, mode.own.body);
    assert.strictEqual(own.status, 200, `${mode.held}: its own completion still completes`);
    assert.strictEqual((await json(requests[1]!)).challengeId, held.challengeId);
    assert.strictEqual(await withContext((context) => context.stepUp?.token), `proof-${mode.held}`);
  }
});

test('a missing, expired, unbound, other-binding or other-kind challenge still answers 409 ChallengeExpired and drops nothing', async () => {
  for (const mode of stepUpModes) {
    const kind = `step-up-${mode.held}`;
    const { op, withContext, calls } = setup({ [mode.upstreamBegin]: [mode.beginAnswer(), mode.beginAnswer()] }, { table: stepUpAlternatives() });
    await withContext(signedIn);
    const expect409 = async (why: string) => {
      const before = await withContext((context) => (context.enrollment ? { ...context.enrollment } : undefined));
      const answer = await op(mode.other.path, mode.other.body);
      assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.ChallengeExpired'], `${mode.held}: ${why}`);
      assert.deepEqual(await withContext((context) => (context.enrollment ? { ...context.enrollment } : undefined)), before, `${mode.held}: ${why} drops nothing`);
    };
    await expect409('no challenge');
    await op(mode.begin);
    await withContext((context) => void (context.enrollment!.expiresAt = Date.now() - 1));
    await expect409('an expired challenge');
    await op(mode.begin);
    await withContext((context) => void (context.bindingId = 'binding-after-change'));
    await expect409('a challenge started under another binding');
    await withContext((context) => void (context.enrollment = { kind, challengeId: 'from-before', expiresAt: Date.now() + 60_000 }));
    await expect409('a challenge held without a binding');
    await withContext((context) => void (context.enrollment = { kind: 'totp-enrollment', challengeId: 'enroll', expiresAt: Date.now() + 60_000, binding: 'x' }));
    await expect409('a challenge of another kind');
    assert.deepEqual(calls(), [mode.upstreamBegin, mode.upstreamBegin], `${mode.held}: nothing but the begins reached the backend`);
  }
});

test('without alternatives the other method on a live held challenge answers 409 ChallengeExpired, as before', async () => {
  for (const mode of stepUpModes) {
    const { op, withContext, calls } = setup({ [mode.upstreamBegin]: [mode.beginAnswer()] }, { table: ceremonyTable() });
    await withContext(signedIn);
    await op(mode.begin);
    const answer = await op(mode.other.path, mode.other.body);
    assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.ChallengeExpired'], mode.held);
    assert.deepEqual(calls(), [mode.upstreamBegin]);
  }
});

test('a held challenge stays with the browser binding that started it: a wrong method under the start binding is admitted, under a sibling binding it reads as expired', async () => {
  const { op, withContext } = setup({ 'POST /auth/identity/step-up/totp': [tasselliSuccessResponse({ challengeId: 'ch-totp', expiresAt: in5() })] }, { table: stepUpAlternatives() });
  await withContext(signedIn);
  await op('/step-up/totp');
  const started = await withContext((context) => context.bindingId);
  assert.strictEqual((await op('/step-up/passkey/complete', { credential: { id: 'c' } })).body.code, 'Bff.ChallengeMethodMismatch');
  await withContext((context) => void (context.bindingId = 'binding-other-tab'));
  assert.strictEqual((await op('/step-up/passkey/complete', { credential: { id: 'c' } })).body.code, 'Bff.ChallengeExpired');
  await withContext((context) => void (context.bindingId = started));
  assert.strictEqual((await op('/step-up/passkey/complete', { credential: { id: 'c' } })).body.code, 'Bff.ChallengeMethodMismatch', 'back under the start binding');
  assert.notInclude(JSON.stringify(await withContext((context) => context.enrollment)), started!, 'only a keyed digest of the binding is held');
});

test('keepInvalidProof and alternatives are checked at construction', () => {
  const totpComplete = tasselliCeremonies['/step-up/totp/complete']!;
  for (const [name, build] of [
    ['keepInvalidProof without stepUp', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, keepInvalidProof: true } } })],
    ['keepInvalidProof on a read', () => ceremonyTable({ entries: { '/x': { kind: 'read', access: 'session', method: 'GET', path: '/x', fields: {}, stepUp: 'proof', keepInvalidProof: true } } })],
    ['keepInvalidProof false', () => ceremonyTable({ entries: { '/x': { ...tasselliCeremonies['/factors/recovery-codes']!, keepInvalidProof: false as unknown as true } } })],
    ['keepInvalidProof on an oidc begin', () => ceremonyTable({ entries: { '/oidc/x': { ...oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }), access: 'session', stepUp: 'proof', keepInvalidProof: true } } })],
    ['alternatives without uses', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, alternatives: ['step-up-totp'] } } })],
    ['alternatives naming its own challenge', () => ceremonyTable({ entries: { '/step-up/totp/complete': { ...totpComplete, alternatives: ['step-up-totp'] } } })],
    ['empty alternatives', () => ceremonyTable({ entries: { '/step-up/totp/complete': { ...totpComplete, alternatives: [] } } })],
    ['an alternative no start holds', () => ceremonyTable({ entries: { '/step-up/totp/complete': { ...totpComplete, alternatives: ['step-up-pasky'] } } })],
    ['an alternative whose start is not enabled', () => ceremonyTable({ enable: ['/step-up/totp', '/step-up/totp/complete'], entries: { '/step-up/totp/complete': { ...totpComplete, alternatives: ['step-up-passkey'] } } })],
  ] as const) {
    assert.throws(build, TypeError, undefined, name);
  }
  assert.doesNotThrow(() => stepUpAlternatives());
  assert.doesNotThrow(() => keepingInvalidProof());
});

test('alternatives need a strategy with binding(): refused at construction without one, and a signed-in binding that reads as none answers 409 ChallengeExpired before anything is sent', async () => {
  const { binding: _binding, ...unbound } = sealedContext();
  assert.throws(() => setup({}, { table: stepUpAlternatives(), strategy: unbound }), TypeError, /binding\(\)/);
  assert.doesNotThrow(() => setup({}, { table: ceremonyTable(), strategy: unbound }), 'a table without alternatives needs no binding');

  const { op, withContext, calls } = setup(
    { 'POST /auth/identity/step-up/totp': [tasselliSuccessResponse({ challengeId: 'ch-totp', expiresAt: in5() })], 'GET /auth/identity/state': [stateAnswer()] },
    { table: stepUpAlternatives(), strategy: { ...sealedContext(), binding: () => null }, ...checked },
  );
  await withContext(signedIn);
  await op('/step-up/totp');
  for (const [path, body] of [['/step-up/passkey/complete', { credential: { id: 'c' } }], ['/step-up/totp/complete', { code: '123456' }]] as const) {
    const answer = await op(path, body);
    assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.ChallengeExpired'], path);
  }
  assert.strictEqual(await withContext((context) => context.enrollment?.challengeId), 'ch-totp', 'the held challenge is untouched');
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/identity/step-up/totp'], 'neither a state read nor a completion after the begin');
});

test('a kept invalid-proof refusal reaches the browser as the Kit error body: code, source, status, trace id and only the sanitized params', async () => {
  const backendBody = tasselliErrorResponse('Authentication.InvalidProof', {
    status: 400,
    traceId: 'b'.repeat(32),
    error: { detail: 'internal detail', proofId: 'p-1' },
    extension: { params: { attempts: 2, reason: 'used', nested: { deep: true }, 'bad-name': 'x', long: 'y'.repeat(101) }, internal: 'not for the browser' },
  });
  const { op, withContext } = setup({ 'DELETE /auth/identity/factors/f-1': [backendBody] }, { table: keepingInvalidProof() });
  await withContext(holdProof('proof-refused'));
  const refused = await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  const { traceId, ...rest } = refused.body;
  assert.strictEqual(refused.status, 400);
  assert.deepEqual(rest, { code: 'Authentication.InvalidProof', source: 'backend', status: 400, params: { attempts: 2, reason: 'used' } });
  assert.isTrue(traceId === undefined || typeof traceId === 'string');
  for (const leaked of ['internal detail', 'p-1', 'not for the browser', 'proof-refused', 'deep']) assert.notInclude(JSON.stringify(refused.body), leaked);
});

// Step-up completions with the product's snapshot check on: every signed-in operation reads the state first, so an
// upstream request that a local refusal should have avoided shows in the calls.
const checked = { stateCheck: () => true };

test('an own-method step-up completion whose challenge was started under another binding of the same session answers 409 ChallengeExpired, reads no state and sends nothing', async () => {
  for (const mode of stepUpModes) {
    for (const [name, table] of [['default', ceremonyTable()], ['alternatives', stepUpAlternatives()]] as const) {
      const { op, withContext, calls } = setup(
        {
          [mode.upstreamBegin]: [mode.beginAnswer()],
          [mode.own.upstream]: [tasselliSuccessResponse({ proof: `proof-${mode.held}`, assurance: 'multiFactor', expiresAt: in5() })],
          'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
        },
        { table, ...checked },
      );
      await withContext(signedIn);
      await op(mode.begin);
      const started = await withContext((context) => ({ binding: context.bindingId, cookies: JSON.stringify(context.cookies), held: { ...context.enrollment } }));
      await withContext((context) => void (context.bindingId = 'binding-after-change'));
      const stale = await op(mode.own.path, mode.own.body, { requestId: 'browser-request-0500' });
      const why = `${mode.held} ${name}`;
      assert.deepEqual([stale.status, stale.body.code], [409, 'Bff.ChallengeExpired'], why);
      assert.strictEqual(await withContext((context) => JSON.stringify(context.cookies)), started.cookies, `${why}: the session is the same`);
      assert.deepEqual(await withContext((context) => ({ ...context.enrollment })), started.held, `${why}: nothing is dropped`);
      assert.deepEqual(await withContext((context) => (context.receipts ?? []).filter((item) => item.id === 'browser-request-0500')), [], `${why}: no receipt`);
      assert.isUndefined(await withContext((context) => context.stepUp), `${why}: no proof`);
      assert.deepEqual(calls(), ['GET /auth/identity/state', mode.upstreamBegin], `${why}: neither a state read nor the completion`);

      await withContext((context) => void (context.enrollment = { kind: `step-up-${mode.held}`, challengeId: 'unbound', expiresAt: Date.now() + 60_000 }));
      const unbound = await op(mode.own.path, mode.own.body);
      assert.deepEqual([unbound.status, unbound.body.code], [409, 'Bff.ChallengeExpired'], `${why}: a challenge held without a binding`);
      assert.deepEqual(calls(), ['GET /auth/identity/state', mode.upstreamBegin], `${why}: still nothing upstream`);

      await withContext((context) => void ((context.bindingId = started.binding), (context.enrollment = started.held as Ctx['enrollment'])));
      const own = await op(mode.own.path, mode.own.body);
      assert.strictEqual(own.status, 200, `${why}: back under the start binding it completes`);
      assert.deepEqual(calls(), ['GET /auth/identity/state', mode.upstreamBegin, 'GET /auth/identity/state', mode.own.upstream, 'GET /auth/identity/state'], `${why}: one state read before and after the completion`);
    }
  }
});

test('an own-method step-up completion with no binding to match answers 409 ChallengeExpired and sends nothing; a strategy without binding() sends it as before', async () => {
  for (const mode of stepUpModes) {
    const { op, withContext, calls } = setup({ [mode.upstreamBegin]: [mode.beginAnswer()] }, { table: ceremonyTable(), strategy: { ...sealedContext(), binding: () => null } });
    await withContext(signedIn);
    await op(mode.begin);
    const answer = await op(mode.own.path, mode.own.body);
    assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.ChallengeExpired'], mode.held);
    assert.deepEqual(calls(), [mode.upstreamBegin], mode.held);

    const { binding: _binding, ...unbound } = sealedContext();
    const plain = setup(
      {
        [mode.upstreamBegin]: [mode.beginAnswer()],
        [mode.own.upstream]: [tasselliSuccessResponse({ proof: `proof-${mode.held}`, assurance: 'multiFactor', expiresAt: in5() })],
        'GET /auth/identity/state': [stateAnswer()],
      },
      { table: ceremonyTable(), strategy: unbound },
    );
    await plain.withContext(signedIn);
    await plain.op(mode.begin);
    assert.strictEqual((await plain.op(mode.own.path, mode.own.body)).status, 200, `${mode.held}: no binding() keeps the default`);
    assert.deepEqual(plain.calls(), [mode.upstreamBegin, mode.own.upstream, 'GET /auth/identity/state']);
  }
});

test('with a state check, a wrong-method, missing or expired step-up challenge is refused with zero upstream requests and the live challenge stays', async () => {
  for (const mode of stepUpModes) {
    const { op, withContext, calls } = setup(
      {
        [mode.upstreamBegin]: [mode.beginAnswer()],
        [mode.own.upstream]: [tasselliSuccessResponse({ proof: `proof-${mode.held}`, assurance: 'multiFactor', expiresAt: in5() })],
        'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer(), stateAnswer()],
      },
      { table: stepUpAlternatives(), ...checked },
    );
    await withContext(signedIn);
    const missing = await op(mode.own.path, mode.own.body);
    assert.deepEqual([missing.status, missing.body.code], [409, 'Bff.ChallengeExpired'], `${mode.held}: missing`);
    assert.deepEqual(calls(), [], `${mode.held}: a missing challenge reaches nothing`);

    await op(mode.begin);
    const held = await withContext((context) => ({ ...context.enrollment }));
    const before = calls().length;
    const wrong = await op(mode.other.path, mode.other.body, { requestId: 'browser-request-0501' });
    assert.deepEqual([wrong.status, wrong.body.code], [400, 'Bff.ChallengeMethodMismatch'], `${mode.held}: wrong method`);
    assert.strictEqual(calls().length - before, 0, `${mode.held}: a wrong method makes zero upstream requests`);
    assert.deepEqual(await withContext((context) => ({ ...context.enrollment })), held, `${mode.held}: the live challenge stays`);
    assert.deepEqual(await withContext((context) => (context.receipts ?? []).filter((item) => item.id === 'browser-request-0501')), [], `${mode.held}: no receipt`);

    await withContext((context) => void (context.enrollment!.expiresAt = Date.now() - 1));
    const expired = await op(mode.own.path, mode.own.body);
    assert.deepEqual([expired.status, expired.body.code], [409, 'Bff.ChallengeExpired'], `${mode.held}: expired`);
    assert.deepEqual(calls(), ['GET /auth/identity/state', mode.upstreamBegin], `${mode.held}: only the begin and its state read`);
  }
});

test('an admitted step-up completion still passes the state and the policy before it is sent', async () => {
  for (const mode of stepUpModes) {
    const own = tasselliCeremonies[mode.own.path]!;
    const table = ceremonyTable({ entries: { [mode.own.path]: { ...own, allow: () => false } } });
    const { op, withContext, calls } = setup({ [mode.upstreamBegin]: [mode.beginAnswer()], 'GET /auth/identity/state': [stateAnswer()] }, { table });
    await withContext(signedIn);
    await op(mode.begin);
    const held = await withContext((context) => ({ ...context.enrollment }));
    const refused = await op(mode.own.path, mode.own.body);
    assert.deepEqual([refused.status, refused.body.code], [403, 'Bff.OperationRefused'], mode.held);
    assert.deepEqual(calls(), [mode.upstreamBegin, 'GET /auth/identity/state'], `${mode.held}: the state read, no completion`);
    assert.deepEqual(await withContext((context) => ({ ...context.enrollment })), held, `${mode.held}: the challenge stays`);
  }
});

test('a signed-out step-up completion answers as before: the policy\'s 401 SignInRequired, otherwise 409 ChallengeExpired, with zero upstream requests', async () => {
  for (const mode of stepUpModes) {
    for (const [name, base] of [['default', {}], ['alternatives', { alternatives: [mode.held === 'totp' ? 'step-up-passkey' : 'step-up-totp'] }]] as const) {
      const cases: [string, Partial<CeremonyEntry>, [number, string]][] = [
        ['policy', { allow: () => true }, [401, 'Bff.SignInRequired']],
        ['no policy', {}, [409, 'Bff.ChallengeExpired']],
      ];
      for (const [policy, extra, expected] of cases) {
        for (const check of [{}, checked]) {
          const why = `${mode.held} ${name} ${policy}${check === checked ? ' state check' : ''}`;
          const table = ceremonyTable({ entries: { [mode.own.path]: { ...tasselliCeremonies[mode.own.path]!, ...base, ...extra } } });
          const { op, withContext, calls } = setup({}, { table, ...check });
          const answer = await op(mode.own.path, mode.own.body);
          assert.deepEqual([answer.status, answer.body.code], expected, why);
          // A challenge left in a signed-out context is never sent either.
          await withContext((context) => void (context.enrollment = { kind: `step-up-${mode.held}`, challengeId: 'left', expiresAt: Date.now() + 60_000, binding: 'x' }));
          const left = await op(mode.own.path, mode.own.body);
          assert.deepEqual([left.status, left.body.code], expected, `${why}, challenge left`);
          assert.deepEqual(calls(), [], why);
        }
      }
    }
  }
});

test('a replayed step-up completion still answers from its receipt after the challenge it spent', async () => {
  for (const mode of stepUpModes) {
    const { op, withContext, calls } = setup(
      {
        [mode.upstreamBegin]: [mode.beginAnswer()],
        [mode.own.upstream]: [tasselliSuccessResponse({ proof: `proof-${mode.held}`, assurance: 'multiFactor', expiresAt: in5() })],
        'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
      },
      { table: ceremonyTable() },
    );
    await withContext(signedIn);
    await op(mode.begin);
    assert.strictEqual((await op(mode.own.path, mode.own.body, { requestId: 'browser-request-0502' })).status, 200);
    const replay = await op(mode.own.path, mode.own.body, { requestId: 'browser-request-0502' });
    assert.strictEqual(replay.status, 200, `${mode.held}: the replay answers`);
    assert.deepEqual(calls(), [mode.upstreamBegin, mode.own.upstream, 'GET /auth/identity/state', 'GET /auth/identity/state'], `${mode.held}: the completion is sent once`);
  }
});

const statelessCodes = (extra: Partial<CeremonyEntry> = {}) => ceremonyTable({ entries: { '/factors/recovery-codes': { ...tasselliCeremonies['/factors/recovery-codes']!, stateless: true, ...extra } } });
const freshCodes = () => tasselliSuccessResponse({ codes: ['CODE-CCCC-3333', 'CODE-DDDD-4444'] });

test('a stateless one-time write delivers its committed answer with no state read after it and keeps a receipt without the value', async () => {
  const { op, withContext, calls, requests } = setup({ 'POST /auth/identity/factors/recovery-codes': [freshCodes(), freshCodes()], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] }, { table: statelessCodes(), ...checked });
  await withContext(holdProof('proof-codes'));
  const done = await op('/factors/recovery-codes', {}, { requestId: 'browser-request-0600' });
  assert.deepEqual([done.status, done.body], [200, { state: null, value: { codes: ['CODE-CCCC-3333', 'CODE-DDDD-4444'] } }]);
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/identity/factors/recovery-codes'], 'one state read before the send, none after');
  assert.strictEqual(requests[1]!.headers.get('x-tasselli-step-up'), 'proof-codes');
  const receipt = await withContext((context) => (context.receipts ?? []).find((item) => item.id === 'browser-request-0600'));
  assert.strictEqual(receipt?.outcome, 'once');
  assert.notProperty(receipt, 'value');
  assert.notInclude(await withContext((context) => JSON.stringify(context)), 'CODE-CCCC');
  const replay = await op('/factors/recovery-codes', {}, { requestId: 'browser-request-0600' });
  assert.deepEqual([replay.status, replay.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered']);
  assert.deepEqual(calls().filter((call) => call.startsWith('POST')), ['POST /auth/identity/factors/recovery-codes'], 'the replay sends nothing');
});

test('a stateless one-time write keeps the policy and session checks before the send', async () => {
  {
    const { op, withContext, calls } = setup({ 'GET /auth/identity/state': [stateAnswer()] }, { table: statelessCodes({ allow: () => false }) });
    await withContext(holdProof('proof-codes'));
    const refused = await op('/factors/recovery-codes', {});
    assert.deepEqual([refused.status, refused.body.code], [403, 'Bff.OperationRefused']);
    assert.deepEqual(calls(), ['GET /auth/identity/state'], 'no send');
    assert.strictEqual(await withContext((context) => context.stepUp?.token), 'proof-codes', 'the proof is not spent');
  }
  {
    const { op, withContext, calls } = setup(
      {
        'GET /auth/identity/state': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 })],
        'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 })],
      },
      { table: statelessCodes({ allow: () => true }) },
    );
    await withContext(holdProof('proof-codes'));
    const refused = await op('/factors/recovery-codes', {});
    assert.deepEqual([refused.status, refused.body.code], [401, 'Bff.SignInRequired'], JSON.stringify(refused.body));
    assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/session/browser/refresh'], 'a lapsed session sends nothing');
  }
});

test('a one-time write without stateless still answers the state read after it', async () => {
  const { op, withContext, calls } = setup({ 'POST /auth/identity/factors/recovery-codes': [freshCodes()], 'GET /auth/identity/state': [stateAnswer(), stateAnswer()] }, { table: ceremonyTable(), ...checked });
  await withContext(holdProof('proof-codes'));
  const done = await op('/factors/recovery-codes', {});
  assert.strictEqual(done.status, 200);
  assert.strictEqual(done.body.state.status, 'authenticated');
  assert.deepEqual(calls(), ['GET /auth/identity/state', 'POST /auth/identity/factors/recovery-codes', 'GET /auth/identity/state']);
});

test('stateless is checked at construction', () => {
  const codes = tasselliCeremonies['/factors/recovery-codes']!;
  for (const [name, build] of [
    ['stateless without oneTime', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, stateless: true } } })],
    ['stateless on a start', () => ceremonyTable({ entries: { '/factors/totp/enrollment': { ...tasselliCeremonies['/factors/totp/enrollment']!, stateless: true } } })],
    ['stateless anonymous', () => ceremonyTable({ entries: { '/x': { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, oneTime: true, stateless: true } } })],
    ['stateless false', () => ceremonyTable({ entries: { '/factors/recovery-codes': { ...codes, stateless: false } } })],
  ] as const) {
    assert.throws(build, TypeError, /stateless/, name);
  }
  assert.doesNotThrow(() => statelessCodes());
});

// ---------------------------------------------------------------------------------------------------------------------
// Email confirmation codes (Tasselli 0.30)

const codeTable = (options: Parameters<typeof emailConfirmationCode>[0] = {}) => ceremonyTable({ enable: [], entries: emailConfirmationCode(options) });
const challenge = (n = 1) => `${String(n).repeat(21).slice(0, 21)}g.${'c'.repeat(42)}w`;
const requested = (n = 1, format: 'numeric' | 'alphanumeric' = 'numeric') =>
  tasselliSuccessResponse({ mode: 'code', codeFormat: format, challengeId: challenge(n), expiresAt: new Date(Date.now() + 600_000).toISOString() }, { status: 202 });
const linkRequested = () => tasselliSuccessResponse({ mode: 'link', codeFormat: null, challengeId: null, expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, { status: 202 });
const confirmed = () => tasselliSuccessResponse({ confirmed: true, address: 'person@example.test' });
const states = (n: number) => Array.from({ length: n }, () => stateAnswer());

test('a code request keeps the challenge id in the context and gives the browser only the mode, the format and the times', async () => {
  const { op, withContext, calls } = setup({ 'POST /auth/identity/email-confirmation/request': [requested(1, 'alphanumeric')], 'GET /auth/identity/state': states(1) }, { table: codeTable() });
  await withContext((context) => signedIn(context));
  const answer = await op(emailConfirmationCodeOperations.request, {});
  assert.strictEqual(answer.status, 200);
  assert.deepEqual(Object.keys(answer.body.value).sort(), ['codeFormat', 'expiresAt', 'mode', 'resendAt']);
  assert.deepEqual([answer.body.value.mode, answer.body.value.codeFormat], ['code', 'alphanumeric']);
  assert.notInclude(JSON.stringify(answer.body), challenge(1));
  const held = await withContext((context) => context.emailConfirmation);
  assert.deepEqual([held?.mode, held?.challengeId, held?.codeFormat, typeof held?.binding], ['code', challenge(1), 'alphanumeric', 'string']);
  const receipts = await withContext((context) => JSON.stringify(context.receipts));
  assert.notInclude(receipts, challenge(1), 'the receipt keeps no challenge id');
  assert.deepEqual(calls(), ['POST /auth/identity/email-confirmation/request', 'GET /auth/identity/state']);
});

test('a code is normalized for its format and sent once with the held challenge; success drops the challenge', async () => {
  for (const [format, typed, sent] of [['numeric', '123 456', '123456'], ['numeric', '123-456', '123456'], ['alphanumeric', 'ab3-x9z', 'AB3X9Z'], ['alphanumeric', 'AB3X9Z', 'AB3X9Z']] as const) {
    const { op, withContext, requests } = setup(
      { 'POST /auth/identity/email-confirmation/request': [requested(1, format)], 'POST /auth/identity/email-confirmation/code': [confirmed()], 'GET /auth/identity/state': states(2) },
      { table: codeTable() },
    );
    await withContext((context) => signedIn(context));
    await op(emailConfirmationCodeOperations.request, {});
    const answer = await op(emailConfirmationCodeOperations.code, { code: typed });
    assert.deepEqual([answer.status, answer.body.value], [200, { confirmed: true, address: 'person@example.test' }]);
    assert.deepEqual(await json(requests.find((request) => request.url.endsWith('/code'))!), { challengeId: challenge(1), code: sent });
    assert.isUndefined(await withContext((context) => context.emailConfirmation?.challengeId));
  }
});

test('a malformed code answers InvalidInput before the backend and keeps the challenge', async () => {
  const { op, withContext, calls } = setup({ 'POST /auth/identity/email-confirmation/request': [requested(1, 'numeric')], 'GET /auth/identity/state': states(1) }, { table: codeTable() });
  await withContext((context) => signedIn(context));
  await op(emailConfirmationCodeOperations.request, {});
  for (const code of ['12345', '1234567', 'ABC123', '\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16', '12345\u0661', 'x'.repeat(33)]) {
    const answer = await op(emailConfirmationCodeOperations.code, { code });
    assert.deepEqual([answer.status, answer.body.code], [400, 'Bff.InvalidInput'], code);
  }
  assert.strictEqual((await withContext((context) => context.emailConfirmation))?.challengeId, challenge(1));
  assert.deepEqual(calls(), ['POST /auth/identity/email-confirmation/request', 'GET /auth/identity/state']);
});

test('a wrong code keeps the challenge; exhausted, expired, used and invalid answers pass as they are and drop it', async () => {
  for (const [code, status] of [
    ['Authentication.EmailConfirmationExhausted', 400],
    ['Authentication.EmailConfirmationExpired', 400],
    ['Authentication.EmailConfirmationUsed', 409],
    ['Authentication.InvalidProof', 400],
  ] as const) {
    const { op, withContext, calls } = setup(
      {
        'POST /auth/identity/email-confirmation/request': [requested()],
        'POST /auth/identity/email-confirmation/code': [tasselliErrorResponse('Authentication.EmailConfirmationWrongCode'), tasselliErrorResponse(code, { status })],
        'GET /auth/identity/state': states(1),
      },
      { table: codeTable() },
    );
    await withContext((context) => signedIn(context));
    await op(emailConfirmationCodeOperations.request, {});
    const wrong = await op(emailConfirmationCodeOperations.code, { code: '111111' });
    assert.deepEqual([wrong.status, wrong.body.code], [400, 'Authentication.EmailConfirmationWrongCode']);
    assert.isDefined(await withContext((context) => context.emailConfirmation), 'a wrong code keeps the challenge');
    const last = await op(emailConfirmationCodeOperations.code, { code: '222222' });
    assert.deepEqual([last.status, last.body.code], [status, code]);
    assert.isUndefined(await withContext((context) => context.emailConfirmation?.challengeId), code);
    const after = await op(emailConfirmationCodeOperations.code, { code: '333333' });
    assert.deepEqual([after.status, after.body.code], [409, 'Bff.ChallengeExpired']);
    assert.strictEqual(calls().filter((call) => call.endsWith('/code')).length, 2, 'the third try reaches no backend');
    const early = await op(emailConfirmationCodeOperations.resend, {});
    assert.deepEqual([early.status, early.body.code], [429, 'Bff.ResendTooSoon'], 'the resend wait outlives the challenge');
    assert.strictEqual(calls().filter((call) => call.endsWith('/request')).length, 1);
  }
});

test('a code without a held challenge, after its expiry or from another binding answers ChallengeExpired and sends nothing', async () => {
  const { op, withContext, calls } = setup({ 'POST /auth/identity/email-confirmation/request': [requested(), requested(2)], 'GET /auth/identity/state': states(2) }, { table: codeTable({ resendAfterSeconds: 0 }) });
  await withContext((context) => signedIn(context));
  assert.strictEqual((await op(emailConfirmationCodeOperations.code, { code: '123456' })).body.code, 'Bff.ChallengeExpired');
  await op(emailConfirmationCodeOperations.request, {});
  await withContext((context) => void (context.emailConfirmation!.expiresAt = Date.now() - 1));
  assert.isUndefined(await withContext((context) => context.emailConfirmation), 'the next read drops a lapsed challenge');
  assert.strictEqual((await op(emailConfirmationCodeOperations.code, { code: '123456' })).body.code, 'Bff.ChallengeExpired');
  await op(emailConfirmationCodeOperations.request, {});
  await withContext((context) => void (context.bindingId = 'another-binding-id'));
  assert.strictEqual((await op(emailConfirmationCodeOperations.code, { code: '123456' })).body.code, 'Bff.ChallengeExpired');
  assert.isUndefined(await withContext((context) => context.emailConfirmation), 'a challenge of another binding is dropped');
  assert.isFalse(calls().some((call) => call.endsWith('/code')));
});

test('a binding change, a sign-out and a refused state drop the held challenge', async () => {
  const { op, withContext } = setup(
    {
      'POST /auth/identity/email-confirmation/request': [requested(), requested(2)],
      'GET /auth/identity/state': [stateAnswer(), withCookies(tasselliAuthenticationState(), tasselliGrantCookies({ client: 'binding-9' }))],
    },
    { table: codeTable({ resendAfterSeconds: 0 }) },
  );
  await withContext((context) => signedIn(context));
  await op(emailConfirmationCodeOperations.request, {});
  assert.isDefined(await withContext((context) => context.emailConfirmation));
  // The state read after this request carries a new client cookie: the backend binding changed.
  await op(emailConfirmationCodeOperations.request, {});
  assert.isUndefined(await withContext((context) => context.emailConfirmation), 'a binding change drops it');
  const signOut = setup(
    { 'POST /auth/identity/email-confirmation/request': [requested()], 'GET /auth/identity/state': states(1), 'POST /auth/session/browser/logout': [tasselliSessionResponse(null, { status: 204 })] },
    { table: ceremonyTable({ enable: ['/session/sign-out'], entries: emailConfirmationCode() }) },
  );
  await signOut.withContext((context) => signedIn(context));
  await signOut.op(emailConfirmationCodeOperations.request, {});
  assert.strictEqual((await signOut.op('/session/sign-out', {})).status, 200);
  assert.isUndefined(await signOut.withContext((context) => context.emailConfirmation), 'a sign-out drops it');
});

test('a resend before resendAt answers 429 ResendTooSoon with Retry-After and sends nothing; a later one replaces the challenge', async () => {
  const { op, withContext, calls } = setup({ 'POST /auth/identity/email-confirmation/request': [requested(1), requested(2)], 'GET /auth/identity/state': states(2) }, { table: codeTable({ resendAfterSeconds: 30 }) });
  await withContext((context) => signedIn(context));
  const first = await op(emailConfirmationCodeOperations.request, {});
  assert.closeTo(Date.parse(first.body.value.resendAt) - Date.now(), 30_000, 2_000);
  const early = await op(emailConfirmationCodeOperations.resend, {});
  assert.deepEqual([early.status, early.body.code, early.response.headers.get('retry-after')], [429, 'Bff.ResendTooSoon', '30']);
  assert.strictEqual(early.body.retryAt, Date.parse(first.body.value.resendAt), 'the exact end of the wait');
  await withContext((context) => void (context.emailConfirmation!.resendAt = Date.now() - 1));
  assert.strictEqual((await op(emailConfirmationCodeOperations.resend, {})).status, 200);
  assert.strictEqual((await withContext((context) => context.emailConfirmation))?.challengeId, challenge(2));
  assert.strictEqual(calls().filter((call) => call.endsWith('/request')).length, 2);
});

test('a link-mode request holds no challenge, so a code answers ChallengeExpired; the link entry refuses uniformly', async () => {
  const { op, withContext, calls } = setup(
    {
      'POST /auth/identity/email-confirmation/request': [linkRequested()],
      'POST /auth/identity/email-confirmation/link': [tasselliErrorResponse('Authentication.EmailConfirmationUsed', { status: 409 }), tasselliErrorResponse('Authentication.EmailConfirmationExpired'), confirmed()],
      'GET /auth/identity/state': states(2),
    },
    { table: codeTable() },
  );
  await withContext((context) => signedIn(context));
  const answer = await op(emailConfirmationCodeOperations.request, {});
  assert.deepEqual([answer.body.value.mode, answer.body.value.codeFormat], ['link', undefined]);
  assert.strictEqual((await op(emailConfirmationCodeOperations.code, { code: '123456' })).body.code, 'Bff.ChallengeExpired');
  for (let i = 0; i < 2; i++) assert.deepEqual(Object.values((({ status, code }) => ({ status, code }))((await op(emailConfirmationCodeOperations.link, { token: canonicalToken })).body)), [400, 'Authentication.InvalidProof']);
  assert.deepEqual((await op(emailConfirmationCodeOperations.link, { token: 'not-a-token' })).body.code, 'Authentication.InvalidProof', 'a malformed token reads the same and is not sent');
  const done = await op(emailConfirmationCodeOperations.link, { token: canonicalToken });
  assert.deepEqual(done.body.value, { confirmed: true, address: 'person@example.test' });
  assert.strictEqual(calls().filter((call) => call.endsWith('/link')).length, 3);
});

test('a lost answer of a code is not sent again: the repeat answers OutcomeUnknown and the challenge stays', async () => {
  const { op, withContext, calls } = setup(
    { 'POST /auth/identity/email-confirmation/request': [requested()], 'POST /auth/identity/email-confirmation/code': [new Response('oops', { status: 502 })], 'GET /auth/identity/state': states(1) },
    { table: codeTable() },
  );
  await withContext((context) => signedIn(context));
  await op(emailConfirmationCodeOperations.request, {});
  const lost = await op(emailConfirmationCodeOperations.code, { code: '123456' }, { requestId: 'browser-email-code-0001' });
  assert.isAtLeast(lost.status, 500);
  const repeat = await op(emailConfirmationCodeOperations.code, { code: '123456' }, { requestId: 'browser-email-code-0001' });
  assert.deepEqual([repeat.status, repeat.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.strictEqual(calls().filter((call) => call.endsWith('/code')).length, 1);
  assert.isDefined(await withContext((context) => context.emailConfirmation));
});

test('a restricted session and a backend refusal of the session pass as the backend answered, with nothing held', async () => {
  const { op, withContext } = setup(
    { 'POST /auth/identity/email-confirmation/request': [tasselliErrorResponse('Authentication.SessionRestricted', { status: 403 })] },
    { table: codeTable() },
  );
  await withContext((context) => signedIn(context));
  const refused = await op(emailConfirmationCodeOperations.request, {});
  assert.deepEqual([refused.status, refused.body.code], [403, 'Authentication.SessionRestricted']);
  assert.isUndefined(await withContext((context) => context.emailConfirmation));
  const kit = setup({ 'GET /auth/identity/state': [restricted('passwordChangeRequired')] }, { table: codeTable({ restrictions: [] }) });
  await kit.withContext((context) => signedIn(context));
  const early = await kit.op(emailConfirmationCodeOperations.request, {});
  assert.deepEqual([early.status, early.body.code], [403, 'Bff.SessionRestricted']);
  assert.deepEqual(kit.calls(), ['GET /auth/identity/state']);
});

test('a malformed request answer is a backend fault and holds nothing', async () => {
  for (const value of [{ mode: 'code', codeFormat: 'hex', challengeId: challenge(), expiresAt: in5() }, { mode: 'code', codeFormat: 'numeric', challengeId: 'short', expiresAt: in5() }, { mode: 'sms', expiresAt: in5() }, { mode: 'code', codeFormat: 'numeric', challengeId: challenge(), expiresAt: 'soon' }]) {
    const { op, withContext } = setup({ 'POST /auth/identity/email-confirmation/request': [tasselliSuccessResponse(value, { status: 202 })] }, { table: codeTable() });
    await withContext((context) => signedIn(context));
    assert.strictEqual((await op(emailConfirmationCodeOperations.request, {})).body.code, 'Bff.InvalidBackendResponse');
    assert.isUndefined(await withContext((context) => context.emailConfirmation));
  }
});

test('the email confirmation entries are checked at construction', () => {
  const entries = emailConfirmationCode({ prefix: '/identity' });
  assert.deepEqual(Object.keys(entries), ['/email-confirmation/request', '/email-confirmation/resend', '/email-confirmation/code', '/email-confirmation/link']);
  assert.strictEqual(entries['/email-confirmation/code']!.path, '/identity/email-confirmation/code');
  assert.strictEqual(entries['/email-confirmation/request'], entries['/email-confirmation/resend']);
  assert.isTrue(Object.values(entries).every((value) => value.access === 'session' && value.retry === undefined));
  assert.throws(() => emailConfirmationCode({ resendAfterSeconds: -1 }), TypeError);
  const bad = (extra: Partial<CeremonyEntry>) => () => ceremonyTable({ enable: [], entries: { '/x': { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, emailChallenge: 'request', ...extra } as CeremonyEntry } });
  assert.doesNotThrow(bad({}));
  for (const extra of [{ access: 'anonymous' }, { retry: 'idempotent' }, { fields: { code: field.text(6) } }, { answer: ['x'] }, { refusal: 'A.B' }, { emailChallenge: 'code' }, { emailChallenge: undefined, resendAfterSeconds: 5 }] as Partial<CeremonyEntry>[]) {
    assert.throws(bad(extra), TypeError, undefined, JSON.stringify(extra));
  }
  assert.doesNotThrow(bad({ emailChallenge: 'code', fields: { code: field.text(32) } }));
});

test('normalizeEmailCode strips the separators Tasselli strips, upper-cases, and refuses anything but six characters of the format', () => {
  assert.strictEqual(normalizeEmailCode('123 456', 'numeric'), '123456');
  assert.strictEqual(normalizeEmailCode(' 1\t2\u00A03.4_5-6 ', 'numeric'), '123456');
  assert.strictEqual(normalizeEmailCode('ab-c12 3', 'alphanumeric'), 'ABC123');
  for (const [value, format] of [['ABC123', 'numeric'], ['12345', 'numeric'], ['\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16', 'numeric'], ['ABC12\u00C9', 'alphanumeric'], ['1'.repeat(33), 'numeric'], ['123/456', 'numeric'], ['\u0131bc123', 'alphanumeric'], ['abcd\uFB01', 'alphanumeric'], ['1234\uFB00', 'alphanumeric'], ['\u017F12345', 'alphanumeric']] as const) {
    assert.isUndefined(normalizeEmailCode(value, format), value);
  }
});

test('a form without JavaScript over 64 KiB is refused while it is read, declared or not', async () => {
  const { ceremonies, calls } = setup({}, { table: codeTable() });
  const forms = emailConfirmationForm({ layer: createContextLayer({ config: withGoogle, store: memoryContextStore() }), operation: ceremonies.operation });
  const refused = { step: 'code' as const, error: { code: 'Bff.InputTooLarge', status: 413 } };
  const event = (body: BodyInit, headers: Record<string, string> = {}) => {
    const request = new Request('https://app.example/settings/email', { method: 'POST', headers: { origin: 'https://app.example', 'content-type': 'application/x-www-form-urlencoded', ...headers }, body, duplex: 'half' } as RequestInit);
    return { ...requestEvent(), request } as unknown as Parameters<typeof forms.actions.code>[0];
  };
  let read = 0;
  const endless = new ReadableStream<Uint8Array>({ pull: (controller) => (++read > 100 ? controller.close() : controller.enqueue(new Uint8Array(16_384).fill(97))) });
  assert.deepEqual(await forms.actions.code(event(endless)), refused);
  assert.isBelow(read, 10, 'the rest is not read');
  assert.deepEqual(await forms.actions.code(event('code=1', { 'content-length': '65537' })), refused);
  assert.deepEqual(await forms.actions.code(event('code=1', { 'content-type': 'text/plain' })), { step: 'code', error: { code: 'Bff.InvalidInput', status: 400 } });
  assert.deepEqual(calls(), []);
});

test('the forms without JavaScript run the same operations: load hands the token and the held format, actions answer the page', async () => {
  const table = codeTable();
  const store = memoryContextStore();
  const { op, withContext, send, browser, csrf, ceremonies } = setup(
    {
      'POST /auth/identity/email-confirmation/request': [requested(1, 'alphanumeric')],
      'POST /auth/identity/email-confirmation/code': [tasselliErrorResponse('Authentication.EmailConfirmationWrongCode'), confirmed()],
      'GET /auth/identity/state': states(4),
    },
    { table, store },
  );
  await withContext((context) => signedIn(context));
  await op('/email-confirmation/request', {}).catch(() => undefined);
  const layer = createContextLayer({ config: withGoogle, store });
  const forms = emailConfirmationForm({ layer, operation: ceremonies.operation });
  const loadEvent = requestEvent({ cookies: { '__Host-app-context': browser()! } });
  const page = await forms.load(loadEvent);
  assert.strictEqual(loadEvent.responseHeaders.get('cache-control'), 'private, no-store', 'the page with the token is never cached');
  assert.strictEqual(page.csrf, csrf());
  assert.match(page.requestIds.code, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual([page.confirmation?.mode, page.confirmation?.codeFormat], ['code', 'alphanumeric']);
  assert.notInclude(JSON.stringify(page), challenge(1));
  const post = (action: (event: any) => Promise<unknown>, fields: Record<string, string>, headers: Record<string, string> = { origin: 'https://app.example' }) =>
    send(async (event) => new Response(JSON.stringify(await action(event))), {
      method: 'POST',
      url: 'https://app.example/settings/email',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    }).then((response) => response.json());
  const early = (await post(forms.actions.request, { csrf: page.csrf, requestId: 'form-request-000000000001' })) as { error: Record<string, unknown> };
  assert.deepEqual([early.error.code, early.error.status, early.error.retryAt], ['Bff.ResendTooSoon', 429, Date.parse(page.confirmation!.resendAt)], 'the exact end of the wait reaches the page');
  assert.deepEqual(await post(forms.actions.code, { csrf: page.csrf, requestId: page.requestIds.code, code: 'abc-123' }), { step: 'code', error: { code: 'Authentication.EmailConfirmationWrongCode', status: 400 } });
  assert.deepEqual(await post(forms.actions.code, { csrf: 'x'.repeat(43), requestId: 'form-request-000000000002', code: 'abc-123' }), { step: 'code', error: { code: 'Bff.CsrfRejected', status: 403 } });
  assert.deepEqual(await post(forms.actions.code, { csrf: page.csrf, requestId: 'form-request-000000000003', code: 'abc-123' }, { origin: 'https://evil.example' }), { step: 'code', error: { code: 'Bff.CsrfRejected', status: 403 } });
  assert.deepEqual(await post(forms.actions.code, { csrf: page.csrf, requestId: 'form-request-000000000004', code: 'ABC123' }), { step: 'code', value: { confirmed: true, address: 'person@example.test' } });
  assert.deepEqual(await post(forms.actions.code, { csrf: page.csrf, requestId: 'form-request-000000000004', code: 'ABC123' }), { step: 'code', value: { confirmed: true, address: 'person@example.test' } }, 'a resubmitted form replays its receipt');
  const multipart = new FormData();
  for (const [name, value] of Object.entries({ csrf: page.csrf, requestId: 'form-request-000000000004', code: 'ABC123' })) multipart.set(name, value);
  const whole = new Response(multipart);
  const sent = { method: 'POST', url: 'https://app.example/settings/email', headers: { origin: 'https://app.example', 'content-type': whole.headers.get('content-type')! }, body: await whole.text() };
  assert.deepEqual(await send(async (event) => Response.json(await forms.actions.code(event)), sent).then((response) => response.json()), { step: 'code', value: { confirmed: true, address: 'person@example.test' } }, 'a multipart form too');
  assert.strictEqual((await forms.load(requestEvent({ cookies: { '__Host-app-context': browser()! } }))).confirmation, null);
  assert.deepEqual(await post(forms.actions.request, { csrf: page.csrf, requestId: 'bad' }), { step: 'request', error: { code: 'Bff.InvalidRequestId', status: 400 } });
});

// A sign-in with a provider's native SDK: the challenge stays in the BFF, and the end is the one of a redirect.
const nativeChallenge = `challenge-${'c'.repeat(33)}`;
const nativeNonce = 'n'.repeat(43);
const idToken = `header.${'p'.repeat(200)}.signature`;
const nativeBegun = () => Response.json({ challengeId: nativeChallenge, nonce: nativeNonce, expiresAt: in5(), clientId: 'ios', secret: 'not for the page' });
const nativeDone = (value?: string) => new Response(null, { status: 204, headers: { 'set-cookie': outcome(value) } });
const nativeTable = (options: Partial<Parameters<typeof oidcNative>[0]> = {}) =>
  ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }), ...oidcNative({ provider: 'acme', path: '/product/oidc/acme/native', ...options }) } });

function native(routes: Record<string, Handler[]> = {}, options: Parameters<typeof setup>[1] = {}) {
  const harness = setup(
    {
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /product/oidc/acme/native/begin': [nativeBegun(), nativeBegun()],
      'POST /product/oidc/acme/native/complete': [nativeDone()],
      ...routes,
    },
    { table: nativeTable(), ...options },
  );
  const sent = (path: string) => harness.requests.filter((request) => new URL(request.url).pathname === path);
  return {
    ...harness,
    begin: () => harness.op('/oidc/acme/native/begin'),
    complete: (requestId = newId(), body: unknown = { nonce: nativeNonce, idToken }) => harness.op('/oidc/acme/native/complete', body, { requestId }),
    completions: () => sent('/product/oidc/acme/native/complete'),
    finishes: () => sent('/auth/identity/login/browser/oidc/complete'),
    cancel: async (flow: string) =>
      harness.send(harness.ceremonies.cancel, { method: 'POST', headers: { origin: 'https://app.example', 'x-app-csrf': harness.csrf()!, 'content-type': 'application/json' }, body: JSON.stringify({ flow }) }),
  };
}

test('a native sign-in keeps its challenge from the page and signs in as after a redirect', async () => {
  const logged: string[] = [];
  const originals = [console.error, console.warn, console.log] as const;
  console.error = console.warn = console.log = (...parts: unknown[]) => void logged.push(parts.join(' '));
  try {
    const seen: UpstreamObservation[] = [];
    const { begin, complete, op, state, withContext, completions, finishes, requests } = native(
      { 'POST /auth/identity/login/browser/oidc/complete': [() => spent(signedInAnswer())], 'GET /auth/identity/state': [stateAnswer()] },
      { observe: (observation) => void seen.push(observation) },
    );
    const begun = await begin();
    assert.strictEqual(begun.status, 200);
    assert.deepEqual([begun.body.state, Object.keys(begun.body.value).sort(), begun.body.value.nonce], [null, ['expiresAt', 'nonce'], nativeNonce]);
    assert.deepEqual(await json(requests.at(-1)!), {});
    const stored = await withContext((context) => ({ kind: context.enrollment?.kind, left: context.enrollment!.expiresAt - Date.now(), text: JSON.stringify(context) }));
    assert.strictEqual(stored.kind, 'oidc-native-acme');
    assert.isAtMost(stored.left, 300_000);
    assert.notInclude(stored.text, nativeNonce, 'the nonce is with the page alone');

    const completed = await complete();
    assert.deepEqual([completed.status, completed.body.state.status, 'value' in completed.body], [200, 'anonymous', false]);
    assert.deepEqual(await json(completions()[0]!), { nonce: nativeNonce, idToken, challengeId: nativeChallenge });
    const waiting = await withContext((context) => ({ pending: context.pending!, enrollment: context.enrollment, text: JSON.stringify(context) }));
    assert.isUndefined(waiting.enrollment);
    const { expiresAt, cancelNonce, ...flow } = waiting.pending;
    assert.deepEqual(flow, { kind: 'oidc', provider: 'acme', purpose: 'login', phase: 'returned', cookies: [`${prefix}continuation`] });
    assert.isString(cancelNonce);
    assert.isAtMost(expiresAt - Date.now(), 300_000);
    for (const text of [waiting.text, begun.response.headers.get('set-cookie') ?? '', JSON.stringify(begun.body), JSON.stringify(completed.body)]) {
      for (const secret of [nativeChallenge, idToken]) assert.notInclude(text, secret);
    }
    assert.match((await state()).flow, /^[A-Za-z0-9_-]{43}$/);

    const signed = await op('/login/oidc/complete');
    assert.deepEqual([signed.status, signed.body.value.status, signed.body.state.status], [200, 'signedIn', 'authenticated']);
    assert.strictEqual(sentOutcome(finishes()[0]), 'sealed');
    assert.deepEqual(await withContext((context) => [context.pending, Object.keys(context.cookies).sort()]), [undefined, ['access', 'client', 'refresh'].map((name) => prefix + name)]);
    assert.deepEqual(seen.filter((observation) => observation.operation === 'sign_in').length, 2, 'the completion and the finish, as the callback and the finish of a redirect');
    for (const secret of [nativeChallenge, idToken, nativeNonce]) assert.notInclude(logged.join('\n'), secret);
  } finally {
    [console.error, console.warn, console.log] = originals;
  }
});

test('the completion of a native sign-in sent again never spends a challenge twice, and a failure tells no secret', async () => {
  const told: string[] = [];
  const originals = [console.error, console.warn, console.log] as const;
  console.error = console.warn = console.log = (...parts: unknown[]) => void told.push(parts.map((part) => (part instanceof Error ? `${part.stack} ${String(part.cause)}` : String(part))).join(' '));
  try {
    await replays(told);
  } finally {
    [console.error, console.warn, console.log] = originals;
  }
  for (const secret of [nativeChallenge, idToken, nativeNonce]) assert.notInclude(told.join('\n'), secret);
});

async function replays(told: string[]) {
  const success = native({ 'GET /auth/identity/state': [stateAnswer()] });
  await success.begin();
  const id = newId();
  const first = await success.complete(id);
  const again = await success.complete(id);
  assert.deepEqual([again.status, again.body.value, again.body.state.status], [first.status, first.body.value, first.body.state.status]);
  const fresh = await success.complete();
  assert.deepEqual([fresh.status, fresh.body.code], [409, 'Bff.ChallengeExpired']);
  assert.strictEqual(success.completions().length, 1);

  // A host that repeats what it got in its refusal.
  const echo = { nonce: nativeNonce, idToken, challengeId: nativeChallenge };
  const refused = native({ 'POST /product/oidc/acme/native/complete': [Response.json({ isSuccess: false, value: echo, error: { code: 'Authentication.ExternalRejected', description: JSON.stringify(echo) } }, { status: 400 })] });
  await refused.begin();
  const answer = await refused.complete(id);
  told.push(JSON.stringify(answer.body));
  assert.deepEqual([answer.status, answer.body.code], [400, 'Authentication.ExternalRejected']);
  assert.isUndefined(await refused.withContext((context) => context.pending));
  for (const requestId of [id, newId()]) {
    const repeated = await refused.complete(requestId);
    assert.deepEqual([repeated.status, repeated.body.code], [409, 'Bff.ChallengeExpired']);
  }
  assert.strictEqual(refused.completions().length, 1);

  const lost = native({ 'POST /product/oidc/acme/native/complete': [() => { throw new Error(`no answer for ${idToken}`); }] });
  await lost.begin();
  const failed = await lost.complete(id);
  assert.strictEqual(failed.status, 503);
  const unknown = await lost.complete(id);
  told.push(JSON.stringify([failed.body, unknown.body]));
  assert.deepEqual([unknown.status, unknown.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.strictEqual((await lost.complete()).body.code, 'Bff.ChallengeExpired');
  assert.strictEqual(lost.completions().length, 1);
}

test('the begin of a native sign-in is answered once, and a new one replaces the challenge', async () => {
  const { op, begin, complete, completions } = native({ 'POST /product/oidc/acme/native/begin': [nativeBegun(), Response.json({ challengeId: 'd'.repeat(43), nonce: nativeNonce, expiresAt: in5() })] });
  const id = newId();
  assert.strictEqual((await op('/oidc/acme/native/begin', {}, { requestId: id })).status, 200);
  assert.strictEqual((await op('/oidc/acme/native/begin', {}, { requestId: id })).body.code, 'Bff.OneTimeResponseAlreadyDelivered');
  await begin();
  await complete();
  assert.strictEqual((await json(completions()[0]!)).challengeId, 'd'.repeat(43));
});

test('a native challenge belongs to its browser, its provider and the binding that began it', async () => {
  const store = memoryContextStore();
  const one = native({}, { store });
  const other = native({}, { store });
  await one.begin();
  const elsewhere = await other.complete();
  assert.deepEqual([elsewhere.status, elsewhere.body.code], [409, 'Bff.ChallengeExpired']);
  assert.lengthOf(other.completions(), 0);

  // The host knows the binding by the client cookie: under another one it refuses, and the challenge is spent.
  const moved = native({ 'POST /product/oidc/acme/native/complete': [(request) => (/client=binding-1/.test(request.headers.get('cookie') ?? '') ? nativeDone() : tasselliErrorResponse('Authentication.ExternalRejected', { status: 400 }))] });
  await moved.begin();
  await moved.withContext((context) => void (context.cookies[`${prefix}client`] = { value: 'binding-9', path: '/' }));
  assert.strictEqual((await moved.complete()).body.code, 'Authentication.ExternalRejected');
  assert.strictEqual((await moved.complete()).body.code, 'Bff.ChallengeExpired');

  const late = native();
  await late.begin();
  await late.withContext((context) => void (context.enrollment!.expiresAt = Date.now()));
  assert.strictEqual((await late.complete()).body.code, 'Bff.ChallengeExpired');
  assert.lengthOf(late.completions(), 0);

  const table = ceremonyTable({ entries: { ...oidcNative({ provider: 'acme', path: '/product/oidc/acme/native' }), ...oidcNative({ provider: 'other', path: '/product/oidc/other/native' }) } });
  const two = native({}, { table });
  await two.begin();
  assert.strictEqual((await two.op('/oidc/other/native/complete', { nonce: nativeNonce, idToken })).body.code, 'Bff.ChallengeExpired');
});

test('a native sign-in that waits for its completion is cancelled with the cookie that would complete it', async () => {
  const { begin, complete, state, cancel, op, withContext, finishes } = native({ 'POST /auth/identity/login/browser/oidc/complete': [tasselliErrorResponse('Authentication.InvalidProof', { status: 401 })] });
  await begin();
  await complete();
  assert.strictEqual((await cancel((await state()).flow)).status, 200);
  assert.deepEqual(await withContext((context) => [context.pending, Object.keys(context.cookies)]), [undefined, [`${prefix}client`]]);
  assert.strictEqual((await op('/login/oidc/complete')).status, 401);
  assert.deepEqual(finishes().map(sentOutcome), [undefined]);
});

test('a native sign-in and a redirect never share a flow: the one begun last ends the other', async () => {
  const redirecting = { 'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })], 'GET /auth/oidc/callback/google': [backAtHost('older')] };
  const callback = (harness: ReturnType<typeof native>) => harness.send(harness.ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c&state=y' });
  const after = native({ ...redirecting, 'POST /auth/identity/login/browser/oidc/complete': [() => { throw new Error('no answer'); }, () => spent(signedInAnswer())], 'GET /auth/identity/state': [stateAnswer()] });
  await after.op('/oidc/google/begin');
  await callback(after);
  assert.strictEqual((await after.op('/login/oidc/complete')).status, 503, 'the older sign-in holds a step');
  await after.begin();
  assert.deepEqual(await after.withContext((context) => [context.pending, context.loginStep, context.oidcOutcome, `${prefix}continuation` in context.cookies]), [undefined, undefined, undefined, false]);
  await after.complete();
  assert.strictEqual((await after.op('/login/oidc/complete')).body.state.status, 'authenticated');
  const [first, second] = after.finishes();
  assert.deepEqual([sentOutcome(first), sentOutcome(second)], ['older', 'sealed']);
  assert.notStrictEqual((await json(first!)).requestId, (await json(second!)).requestId, 'a step of its own');

  // Begun in another tab while the sheet of the provider was open, back from its provider and with a step of its own.
  const between = native({ ...redirecting, 'GET /auth/oidc/callback/google': [backAtHost('older')], 'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl })], 'POST /auth/identity/login/browser/oidc/complete': [() => { throw new Error('no answer'); }, () => spent(signedInAnswer())], 'GET /auth/identity/state': [stateAnswer()] });
  await between.begin();
  await between.op('/oidc/google/begin');
  await callback(between);
  await between.op('/login/oidc/complete');
  await between.complete();
  assert.notInclude(between.completions()[0]!.headers.get('cookie') ?? '', 'older');
  await callback(between);
  assert.strictEqual(between.calls().filter((call) => call === 'GET /auth/oidc/callback/google').length, 1, 'the older callback finds no flow');
  assert.strictEqual((await between.op('/login/oidc/complete')).body.state.status, 'authenticated');
  assert.deepEqual(between.finishes().map(sentOutcome), ['older', 'sealed']);
  assert.notStrictEqual((await json(between.finishes()[0]!)).requestId, (await json(between.finishes()[1]!)).requestId);
});

test('the fields and the answer of a native sign-in are bounded, and take what the product adds', async () => {
  const table = nativeTable({ answer: ['clientId'], fields: { code: field.text(512, { optional: true }) } });
  const { begin, complete, completions } = native({ 'POST /product/oidc/acme/native/complete': [nativeDone(), nativeDone()] }, { table });
  const begun = await begin();
  assert.deepEqual([begun.body.value.clientId, begun.body.value.secret, begun.body.value.challengeId], ['ios', undefined, undefined]);
  for (const body of [
    {},
    { nonce: nativeNonce },
    { idToken },
    { nonce: 'n'.repeat(42), idToken },
    { nonce: `${'n'.repeat(42)}.`, idToken },
    { nonce: nativeNonce, idToken: 'x'.repeat(16_385) },
    { nonce: nativeNonce, idToken, challengeId: nativeChallenge },
    { nonce: nativeNonce, idToken, other: 'x' },
  ]) {
    const refused = await complete(newId(), body);
    assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput']);
  }
  assert.lengthOf(completions(), 0, 'and the challenge stays');
  const longest = 'x'.repeat(16_384);
  assert.strictEqual((await complete(newId(), { nonce: nativeNonce, idToken: longest, code: 'c1' })).status, 200);
  assert.deepEqual(await json(completions()[0]!), { nonce: nativeNonce, idToken: longest, code: 'c1', challengeId: nativeChallenge });

  for (const wrong of [{ answer: ['challengeId'] }, { answer: 'value' }, { fields: { nonce: field.text(9) } }, { fields: { idToken: field.text(9) } }, { fields: { challengeId: field.text(9) } }, { provider: 'Acme' }, { path: 'product' }]) {
    assert.throws(() => nativeTable(wrong as never), TypeError);
  }
  const [beginEntry] = Object.values(oidcNative({ provider: 'acme', path: '/x' }));
  for (const change of [{ answer: 'value' }, { oneTime: undefined }, { access: 'session' }, { nativeProvider: 'A' }]) {
    assert.throws(() => ceremonyTable({ entries: { '/a': { ...beginEntry!, ...change } as CeremonyEntry } }), TypeError, /nativeProvider/);
  }
});

test('an entry with errorFields names the refused fields to the browser, and an entry without it does not', async () => {
  const entry = { kind: 'write', access: 'session', method: 'POST', fields: { name: field.text(40) } } as const;
  const table = ceremonyTable({ enable: [], entries: { '/customers': { ...entry, path: '/customers', errorFields: true }, '/orders': { ...entry, path: '/orders' } } });
  const refusal = () => new Response(JSON.stringify({ isSuccess: false, error: { code: 'Validation.General', errors: [{ code: 'NotEmptyValidator', description: 'canary', field: 'name' }] } }), { status: 400, headers: { 'content-type': 'application/json' } });
  const { op, withContext } = setup({ 'POST /customers': [refusal()], 'POST /orders': [refusal()] }, { table });
  await withContext((context) => signedIn(context));
  const named = await op('/customers', { name: 'x' });
  assert.deepEqual([named.status, named.body.code, named.body.fields], [400, 'Validation.General', [{ field: 'name', code: 'NotEmptyValidator' }]]);
  assert.notInclude(JSON.stringify(named.body), 'canary');
  const plain = await op('/orders', { name: 'x' });
  assert.strictEqual(plain.body.code, 'Validation.General');
  assert.notProperty(plain.body, 'fields');
});

test('errorFields belongs to a write or read without a uniform refusal, and a confirm entry hands it to its resume', () => {
  const entry = { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {} } as const;
  const make = (extra: object) => () => ceremonyTable({ enable: [], entries: { '/x': { ...entry, ...extra } } });
  assert.throws(make({ errorFields: true, refusal: 'Authentication.InvalidProof' }), TypeError);
  assert.throws(make({ errorFields: false }), TypeError);
  assert.throws(make({ errorFields: true, kind: 'start' }), TypeError);
  const confirming = ceremonyTable({ enable: [], entries: { ...actionConfirmation(), '/x': { ...entry, confirm: true, errorFields: true } } });
  assert.isTrue(confirming.entries['/x/resume']!.errorFields);
  assert.isTrue(confirming.routes.some((route) => route.errorFields === true && route.path.test('/x')));
});

test('two operations on one backend route agree on errorFields, or the table names both', () => {
  const entry = { kind: 'write', access: 'session', method: 'POST', path: '/customers/{id}', fields: { id: field.text(40, { pattern: /^[a-z0-9]+$/ }) } } as const;
  const make = (one: object, other: object, more: object = {}) => () => ceremonyTable({ enable: [], entries: { '/one': { ...entry, ...one }, '/other': { ...entry, ...other } }, ...more });
  for (const [one, other] of [[{ errorFields: true }, {}], [{}, { errorFields: true }]] as const) {
    assert.throws(make(one, other), TypeError, /\/other: errorFields differs from \/one/);
  }
  const both = make({ errorFields: true }, { errorFields: true }, { aliases: { '/alias': '/one' } })();
  assert.deepEqual(both.routes.map((route) => route.errorFields), [true]);
  assert.lengthOf(make({ errorFields: true }, { method: 'PUT' })().routes, 2, 'another method is another route');
  assert.lengthOf(make({ errorFields: true }, { path: '/customers/{id}/name' })().routes, 2);
});

test('of two operations on one backend route, the one with errorUserId names the person and the other does not, in either order', async () => {
  const person = '6f1c2d3e-4a5b-4c6d-8e7f-90a1b2c3d4e5';
  const entry = { kind: 'write', access: 'session', method: 'POST', path: '/roles/assignments', fields: { roleId: field.text(40) } } as const;
  const [naming, plain] = [{ '/naming': { ...entry, errorUserId: true } }, { '/plain': entry }];
  for (const entries of [{ ...naming, ...plain }, { ...plain, ...naming }]) {
    const table = ceremonyTable({ enable: [], entries });
    const refusal = () => new Response(JSON.stringify({ code: 'Roles.VersionConflict', userId: person }), { status: 409, headers: { 'content-type': 'application/json' } });
    const { op, withContext } = setup({ 'POST /roles/assignments': [refusal(), refusal()] }, { table });
    await withContext((context) => signedIn(context));
    const answers = [await op('/naming', { roleId: 'r1' }), await op('/plain', { roleId: 'r1' })];
    assert.deepEqual(answers.map(({ status, body }) => [status, body.code, body.userId]), [[409, 'Roles.VersionConflict', person], [409, 'Roles.VersionConflict', undefined]], Object.keys(entries).join());
  }
});
