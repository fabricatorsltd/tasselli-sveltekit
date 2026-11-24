import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies, field, foundationCeremonies, oidcBegin, type CeremonyTable } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { google, providerRegistry } from './providers.ts';
import { createSession } from './session.ts';
import {
  fakeSend,
  foundationAuthenticationState,
  foundationCookie,
  foundationErrorResponse,
  foundationGrantCookies,
  foundationLoginSecondFactor,
  foundationLoginSignedIn,
  foundationSessionContext,
  foundationSessionGrant,
  foundationSessionResponse,
  foundationSuccessResponse,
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
    providers: ['google'],
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.repeat(43),
    singleNode: 'true',
  }),
  { sealedContext: true },
);
const withGoogle = config;

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);
type Answer = { status: number; body: any; response: Response };

const prefix = '__Host-foundation-';
const providers = providerRegistry([google()]);
const authorizeUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x&state=y';
const in5 = () => new Date(Date.now() + 300_000).toISOString();
const client = (value = 'binding-1') => foundationCookie(`${prefix}client`, value, { maxAge: 30 * 86_400 });
const contextAnswer = () => foundationSessionResponse(foundationSessionContext({ csrfToken: 'csrf-1' }), { cookies: [client()] });
const stateAnswer = () => foundationSuccessResponse(foundationAuthenticationState());
const withCookies = (value: unknown, cookies: string[]) => {
  const headers = new Headers();
  for (const line of cookies) headers.append('set-cookie', line);
  return foundationSuccessResponse(value, { headers });
};
const signedInAnswer = () => withCookies(foundationLoginSignedIn({ csrfToken: 'csrf-2' }), foundationGrantCookies({ client: 'binding-2' }));
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

const settings = {
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.repeat(40),
  locales: ['en'],
  baseLocale: 'en',
  stateDirectory: '/var/lib/app',
  stateKey: 'q'.repeat(43),
  singleNode: 'true',
};
const withoutProviders = defineBffConfig(() => settings, { sealedContext: true });
const googleTable = () => ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } });

function setup(routes: Record<string, Handler[]>, options: { table?: CeremonyTable; config?: typeof config } = {}) {
  const table = options.table ?? googleTable();
  const config = options.config ?? withGoogle;
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: table.routes } });
  const elevation = createElevation({ session });
  const ceremonies = createCeremonies({ config, session, elevation, table, providers, oidc: { returnPath: '/login/oidc' } });
  let id: string | undefined;
  let csrf: string | undefined;

  async function send(handler: (event: any) => Promise<Response> | Response, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string }) {
    const event = requestEvent({ url: init.url ?? 'https://app.example/api/x', method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { '__Host-app-context': id } : {} });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === '__Host-app-context').at(-1);
    if (write?.value) id = write.value;
    return response;
  }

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

  const withContext = async <T>(action: (context: Ctx) => T | Promise<T>): Promise<T> => {
    if (!id) await state();
    return layer.withContext(requestEvent({ cookies: { '__Host-app-context': id! } }), async (context) => action(context));
  };

  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { ceremonies, send, state, op, withContext, calls, requests: fake.calls, csrf: () => csrf };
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
  assert.deepEqual(answer.body.value, { status: 'signedIn', userId: 'u1' });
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
      foundationErrorResponse('Authentication.Conflict', { status: 409 }),
      foundationErrorResponse('Authentication.InvalidCredentials', { status: 400 }),
      foundationErrorResponse('Authentication.InvalidCredentials', { status: 400 }),
    ],
  });
  const body = { login: 'a', password: 'p' };
  const first = await op('/login/password', body, { requestId: 'browser-request-0001' });
  assert.strictEqual(first.status, 503);
  const again = await op('/login/password', body, { requestId: 'browser-request-0001' });
  assert.deepEqual([again.body.code, again.status], ['Bff.OutcomeUnknown', 409], 'a retry of an unknown outcome is not executed again');
  assert.strictEqual((await op('/login/password', body)).body.code, 'Authentication.Conflict');
  assert.strictEqual((await op('/login/password', body)).body.code, 'Authentication.InvalidCredentials');
  assert.isUndefined(await withContext((context) => context.loginRetry), 'a refusal ends the step');
  await op('/login/password', body);
  const ids = await Promise.all(requests.slice(1).map(async (request) => (await json(request)).requestId));
  assert.strictEqual(ids.length, 4);
  assert.strictEqual(ids[1], ids[0], 'kept across the 5xx');
  assert.strictEqual(ids[2], ids[0], 'kept across 409 Conflict');
  assert.notStrictEqual(ids[3], ids[0], 'new after a refusal');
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
    'POST /auth/identity/login/browser/password': [foundationSuccessResponse(foundationLoginSecondFactor({ continuation: 'cont-1', methods: ['totp'] }))],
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
    'POST /auth/identity/passkey-login/browser/begin': [foundationSuccessResponse(challenge)],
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
  const grant = withCookies(foundationSessionGrant(), foundationGrantCookies({ client: 'binding-2' }));
  const { op } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/passkey-login/browser/begin': [foundationSuccessResponse({ challengeId: 'ch-1', publicKey: {}, expiresAt: in5() })],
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
    'POST /auth/identity/login/browser/email-link': [foundationSuccessResponse({}, { status: 202 })],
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
    'POST /auth/identity/password-reset/browser/complete': [foundationErrorResponse('Authentication.PasswordPolicy', { status: 422 }), foundationSuccessResponse({})],
  });
  const body = { token: 't', newPassword: 'n' };
  assert.strictEqual((await op('/password-reset/complete', body, { requestId: 'browser-request-0003' })).status, 422);
  assert.strictEqual((await op('/password-reset/complete', body, { requestId: 'browser-request-0003' })).status, 200);
});

test('receipts are capped and lapse', async () => {
  const { op, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/email-link': Array.from({ length: 34 }, () => foundationSuccessResponse({}, { status: 202 })),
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
    'POST /auth/identity/factors/totp/enrollment': [foundationSuccessResponse(enrollment)],
    'POST /auth/identity/factors/totp/enrollment/complete': [foundationSuccessResponse({ signInAgainForMfa: false })],
    'GET /auth/identity/state': [stateAnswer()],
  });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000 };
  });
  const begin = await op('/factors/totp/enrollment', { name: 'Phone' }, { requestId: 'browser-request-0004' });
  assert.deepEqual(begin.body, { state: null, value: { sharedSecret: 'SECRETBASE32', provisioningUri: 'otpauth://totp/x', expiresAt: enrollment.expiresAt } });
  assert.strictEqual(requests[0]!.headers.get('x-fabricators-step-up'), 'proof-1');
  const replay = await op('/factors/totp/enrollment', { name: 'Phone' }, { requestId: 'browser-request-0004' });
  assert.deepEqual([replay.body.code, replay.status], ['Bff.OneTimeResponseAlreadyDelivered', 409]);
  assert.notInclude(await withContext((context) => JSON.stringify(context)), 'SECRETBASE32');
  const complete = await op('/factors/totp/enrollment/complete', { code: '123456' });
  assert.deepEqual(complete.body.value, { signInAgainForMfa: false });
  assert.deepEqual(await json(requests[1]!), { code: '123456', challengeId: 'ch-1' });
  assert.isNull(requests[1]!.headers.get('x-fabricators-step-up'), 'the completion sends no proof');
  assert.deepEqual(calls(), ['POST /auth/identity/factors/totp/enrollment', 'POST /auth/identity/factors/totp/enrollment/complete', 'GET /auth/identity/state']);
});

test('a step-up proof stays in the context, is never sent to the browser and is spent once', async () => {
  const { op, withContext, requests, calls } = setup({
    'POST /auth/identity/step-up/totp': [foundationSuccessResponse({ challengeId: 'ch-9', expiresAt: in5() })],
    'POST /auth/identity/step-up/totp/complete': [foundationSuccessResponse({ proof: 'proof-secret-1', assurance: 'multiFactor', expiresAt: in5() })],
    'DELETE /auth/identity/factors/f-1': [new Response(null, { status: 204 })],
    'DELETE /auth/identity/factors/f-2': [foundationErrorResponse('Authentication.StepUpRequired', { status: 401 })],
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
  assert.strictEqual(requests[3]!.headers.get('x-fabricators-step-up'), 'proof-secret-1');
  assert.isNull(requests[3]!.headers.get('content-type'), 'a DELETE carries no body');
  assert.isNull(requests[5]!.headers.get('x-fabricators-step-up'), 'never twice');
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
    'POST /auth/identity/password': [foundationSuccessResponse({ restrictionLifted: false, otherSessionsRevoked: true })],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer(), stateAnswer()],
  });
  await withContext(signedIn);
  const body = { currentPassword: 'old', newPassword: 'new' };
  const first = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual(first.body.value, { restrictionLifted: false, otherSessionsRevoked: true });
  const replay = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual(replay.body.value, first.body.value);
  await withContext((context) => void (context.cookies[`${prefix}client`]!.value = 'binding-other'));
  const moved = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual([moved.body.code, moved.status], ['Bff.BindingChanged', 409]);
  await withContext((context) => void (context.cookies = {}));
  const gone = await op('/password/change', body, { requestId: 'browser-request-0005' });
  assert.deepEqual([gone.body.code, gone.status], ['Bff.SignInRequired', 401]);
  assert.strictEqual(calls().filter((call) => call === 'POST /auth/identity/password').length, 1);
});

test('reads answer the state and the value', async () => {
  const factors = [{ id: 'f-1', name: 'Phone', method: 'totp', createdAt: in5() }];
  const { send, ceremonies, withContext } = setup({ 'GET /auth/identity/factors': [foundationSuccessResponse(factors)], 'GET /auth/identity/state': [stateAnswer()] });
  await withContext(signedIn);
  const answer = await (await send(ceremonies.operation('/factors'), {})).json();
  assert.deepEqual(answer.value, factors);
  assert.strictEqual(answer.state.status, 'authenticated');
});

test('an OIDC begin keeps a checked authorization URL and navigate sends the browser there once', async () => {
  const { op, send, ceremonies, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }, { headers: { 'set-cookie': foundationCookie('__Host-foundation.oidc.i1', 'v', { sameSite: 'None' }) } })],
  });
  const begin = await op('/oidc/google/begin');
  assert.deepEqual(begin.body, { state: null, value: { navigate: '/api/oidc/navigate' } });
  assert.notInclude(JSON.stringify(begin.body), 'accounts.google.com');
  assert.strictEqual(requests[1]!.headers.get('x-session-csrf'), 'csrf-1');
  assert.property(await withContext((context) => context.cookies), '__Host-foundation.oidc.i1');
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
  const continuation = foundationCookie(`${prefix}continuation`, 'sealed', { maxAge: 300 });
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
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'code=c2&state=s2&id_token=x',
  });
  assert.deepEqual([form.status, form.headers.get('location')], [303, '/login/oidc']);
  assert.strictEqual(await requests[4]!.text(), 'code=c2&state=s2&id_token=x');
  assert.strictEqual(requests[4]!.headers.get('content-type'), 'application/x-www-form-urlencoded');
  assert.isUndefined((await state()).flowError);
});

test('an OIDC callback is refused without a flow, off a local path, or too large; the page reads why', async () => {
  const { op, send, ceremonies, state, calls } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/oidc/google/begin': [Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl }), Response.json({ authorizationUrl: authorizeUrl })],
    'GET /auth/oidc/callback/google': [
      new Response(null, { status: 302, headers: { location: 'https://evil.example/login/oidc' } }),
      new Response(null, { status: 302, headers: { location: '//evil.example/x' } }),
    ],
  });
  const callback = (init = {}) => send(ceremonies.oidcCallback('google'), { url: 'https://app.example/auth/oidc/callback/google?code=c', ...init });
  assert.strictEqual((await callback()).headers.get('location'), '/login/oidc');
  assert.strictEqual((await state()).flowError, 'Bff.FlowExpired');
  assert.deepEqual(calls(), [], 'no flow, no call');
  for (let index = 0; index < 2; index++) {
    await op('/oidc/google/begin');
    const back = await callback();
    assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc'], 'never the backend location');
    assert.strictEqual((await state()).flowError, 'Bff.OidcCallbackRejected');
  }
  await op('/oidc/google/begin');
  await callback({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'x='.padEnd(40_000, 'y') });
  assert.strictEqual((await state()).flowError, 'Bff.InputTooLarge');
  assert.throws(() => ceremonies.oidcCallback('microsoft'), TypeError);
});

test('AccountNotLinked reaches the browser with the registration handle', async () => {
  const { op } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/oidc/complete': [
      foundationErrorResponse('Authentication.AccountNotLinked', { status: 403, error: { registration: 'h'.repeat(43), registrationExpiresAt: '2026-11-23T10:10:00+00:00' } }),
    ],
  });
  const answer = await op('/login/oidc/complete');
  assert.deepEqual([answer.status, answer.body.code, answer.body.source], [403, 'Authentication.AccountNotLinked', 'backend']);
  assert.deepEqual(answer.body.params, { registration: 'h'.repeat(43), registrationExpiresAt: '2026-11-23T10:10:00+00:00' });
});

test('cancel needs an admitted write and drops the flow in progress', async () => {
  const { send, ceremonies, csrf, withContext, state } = setup({});
  await state();
  await withContext((context) => {
    context.pending = { kind: 'second-factor', continuation: 'c', methods: ['totp'], expiresAt: Date.now() + 60_000 };
    context.enrollment = { kind: 'step-up-totp', challengeId: 'x', expiresAt: Date.now() + 60_000 };
    context.flowError = 'Bff.FlowExpired';
  });
  const refused = await send(ceremonies.cancel, { method: 'POST', headers: { origin: 'https://evil.example', 'x-app-csrf': csrf()! } });
  assert.strictEqual(refused.status, 403);
  const answer = await send(ceremonies.cancel, { method: 'POST', headers: { origin: 'https://app.example', 'x-app-csrf': csrf()! } });
  assert.strictEqual((await answer.json()).state.status, 'anonymous');
  assert.deepEqual(await withContext((context) => [context.pending, context.enrollment, context.flowError]), [undefined, undefined, undefined]);
});

test('sign-out ends the session and rotates the token', async () => {
  const { op, withContext, csrf, calls } = setup({ 'POST /auth/session/browser/logout': [foundationSessionResponse(null)] });
  await withContext(signedIn);
  const before = csrf() ?? (await withContext((context) => context.csrf));
  const answer = await op('/session/sign-out');
  assert.strictEqual(answer.body.state.status, 'anonymous');
  assert.notStrictEqual(answer.body.state.csrf, before);
  assert.deepEqual(await withContext((context) => context.cookies), {});
  assert.deepEqual(calls(), ['POST /auth/session/browser/logout']);
});

test('the table is restricted, extended and checked at construction', () => {
  const small = ceremonyTable({ enable: ['/login/password'], entries: { '/profile/name': { kind: 'write', access: 'session', method: 'POST', path: '/profile/name', fields: { name: field.text(64) } } } });
  assert.deepEqual(Object.keys(small.entries), ['/login/password', '/profile/name']);
  assert.deepEqual(small.routes.map((route) => `${route.method} ${route.path.source}`), ['POST ^\\/auth\\/identity\\/login\\/browser\\/password$', 'POST ^\\/profile\\/name$']);
  const full = ceremonyTable({ entries: { '/oidc/google/begin': oidcBegin({ provider: 'google', path: '/auth/oidc/google/begin' }) } });
  assert.isTrue(full.routes.some((route) => route.method === 'POST' && route.path.test('/auth/oidc/callback/google') && route.redirect));
  assert.isTrue(full.routes.some((route) => route.method === 'DELETE' && route.path.test('/auth/identity/factors/f-1') && route.bodyless));
  assert.isFalse(full.routes.some((route) => route.path.test('/auth/identity/factors/a/b')));
  assert.strictEqual(Object.keys(foundationCeremonies).length, 30);

  const bad: [string, () => unknown][] = [
    ['unknown Foundation ceremony', () => ceremonyTable({ enable: ['/nope'] })],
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
    ['bad callback path', () => ceremonyTable({ oidcCallbackPath: '/auth/oidc/callback' })],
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
