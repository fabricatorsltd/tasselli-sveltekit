import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies, field, tasselliCeremonies, type CeremonyEntry } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { unsealRemembered } from '../../tasselli-bff/src/internal/crypto.ts';
import { readRememberedFactor } from '../../tasselli-bff/src/internal/remembered.ts';
import { createSession, sealedContext } from './session.ts';
import {
  fakeSend,
  memoryContextStore,
  requestEvent,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliLoginSecondFactor,
  tasselliLoginSignedIn,
  tasselliRememberedFactorCookie,
  tasselliSessionContext,
  tasselliSessionResponse,
  tasselliSuccessResponse,
} from './testing.ts';

// The remembered factor of Tasselli 0.34 as the ceremonies and the session see it: taken from a login answer into the
// Kit's own sealed cookie, presented on the next primary login and on the state, suppressed after a tenant entry refused
// for a second factor, forgotten through the two routes, and never shown to the page.

const stateKey = 'q'.padEnd(43, '01234');
const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-tasselli-';
const rfName = '__Host-app-context-rf';
const secret = 'S'.padEnd(43, '01234');
const other = 'T'.repeat(43);
const client = () => tasselliCookie(`${prefix}client`, 'binding-1', { maxAge: 30 * 86_400 });
const contextAnswer = () => tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [client()] });
const stateAnswer = (overrides: Record<string, unknown> = {}) => tasselliSuccessResponse(tasselliAuthenticationState(overrides));
const offered = (scope: 'zone' | 'anyNetwork' = 'zone') => tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['totp', 'passkey'], rememberFactorScope: scope }));
const grant = (cookies: string[] = []) => {
  const headers = new Headers();
  for (const line of [...tasselliGrantCookies({ client: 'binding-2' }), ...cookies]) headers.append('set-cookie', line);
  return tasselliSuccessResponse(tasselliLoginSignedIn({ csrfToken: 'csrf-2' }), { headers });
};
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

function setup(routes: Record<string, Handler[]>, options: { table?: ReturnType<typeof ceremonyTable> } = {}) {
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const table = options.table ?? ceremonyTable();
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [...table.routes] } });
  const ceremonies = createCeremonies({ config, session, elevation: createElevation({ session }), table });
  let id: string | undefined;
  let csrf: string | undefined;
  // The cookies of the browser besides the context: what it sends back, with the flags the Kit set.
  const jar = new Map<string, { value: string; options: Record<string, unknown> | undefined }>();

  async function send(handler: (event: any) => Promise<Response> | Response, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string }) {
    const cookies: Record<string, string> = id ? { '__Host-app-context': id } : {};
    for (const [name, cookie] of jar) cookies[name] = cookie.value;
    const event = requestEvent({ url: init.url ?? 'https://app.example/api/x', method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === '__Host-app-context').at(-1);
    if (write?.value) id = write.value;
    for (const item of event.cookieWrites) {
      if (item.name === '__Host-app-context') continue;
      if (item.value === undefined || item.value === '') jar.delete(item.name);
      else jar.set(item.name, { value: item.value, options: item.options });
    }
    return response;
  }
  async function state() {
    const body = await (await send(ceremonies.getState, {})).json();
    csrf = body.csrf;
    return body;
  }
  async function op(path: string, body: unknown = {}, request: { method?: string; headers?: Record<string, string> } = {}) {
    if (!csrf) await state();
    const response = await send(ceremonies.operation(path), {
      method: request.method ?? 'POST',
      url: `https://app.example/api${path}`,
      headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': newId(), ...request.headers },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json, response };
  }
  const withContext = async <T>(action: (context: Ctx) => T | Promise<T>): Promise<T> => {
    if (!id) await state();
    return layer.withContext(requestEvent({ cookies: { '__Host-app-context': id! } }), async (context) => action(context));
  };
  const held = async () => {
    const cookie = jar.get(rfName);
    return cookie ? (await unsealRemembered(stateKey, cookie.value)) as { s: string; e: number; k?: number } | undefined : undefined;
  };
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { op, state, withContext, calls, requests: fake.calls, jar, held, store, send, ceremonies };
}

const password = { login: 'person@example.test', password: 'a long password' };
const header = 'x-tasselli-remembered-factor';

function signedIn(context: Ctx) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

test('a login offered the remembered factor shows it to the page, also after a reload, and sends the ticked flag only then', async () => {
  const { op, state, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [offered('anyNetwork')],
    'POST /auth/identity/login/browser/second-factor/totp': [grant()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  const first = await op('/login/password', password);
  assert.deepEqual(first.body.value, { status: 'secondFactorRequired', methods: ['totp', 'passkey'], expiresAt: first.body.value.expiresAt, rememberFactorOffered: true, rememberFactorScope: 'anyNetwork' });
  assert.deepEqual([first.body.state.rememberFactorOffered, first.body.state.rememberFactorScope], [true, 'anyNetwork']);
  const reloaded = await state();
  assert.deepEqual([reloaded.status, reloaded.rememberFactorOffered, reloaded.rememberFactorScope], ['second-factor-required', true, 'anyNetwork']);
  assert.strictEqual(await withContext((context) => (context.pending as { rememberFactorScope?: string }).rememberFactorScope), 'anyNetwork');
  assert.strictEqual((await op('/login/second-factor/totp', { code: '123456', rememberFactor: true })).status, 200);
  const sent = await requests.find((request) => request.url.endsWith('/second-factor/totp'))!.clone().json();
  assert.deepEqual([sent.code, sent.rememberFactor], ['123456', true]);
});

test('the flag is left out unless it is true and the login offered it; a host that offers nothing never reads it', async () => {
  const { op, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['totp'] })), tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-2', methods: ['totp'], rememberFactorScope: 'zone' }))],
    'POST /auth/identity/login/browser/second-factor/totp': [tasselliErrorResponse('Authentication.InvalidProof', { status: 400 }), tasselliErrorResponse('Authentication.InvalidProof', { status: 400 })],
  });
  const first = await op('/login/password', password);
  assert.isUndefined(first.body.value.rememberFactorOffered);
  assert.isUndefined(first.body.state.rememberFactorScope);
  await op('/login/second-factor/totp', { code: '123456', rememberFactor: true });
  await op('/login/password', password);
  await op('/login/second-factor/totp', { code: '123456', rememberFactor: false });
  const bodies = await Promise.all(requests.filter((request) => request.url.endsWith('/second-factor/totp')).map((request) => request.clone().json()));
  assert.deepEqual(bodies.map((body) => 'rememberFactor' in body), [false, false]);
});

test('a grant a login issued moves from the host cookie into a sealed Strict cookie of the Kit, and nowhere else', async () => {
  const { op, jar, held, store, requests, withContext, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [offered()],
    'POST /auth/identity/login/browser/second-factor/totp': [grant([tasselliRememberedFactorCookie({ secret, maxAge: 7 * 86_400 })])],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null, { cookies: [] })],
  });
  await op('/login/password', password);
  const answer = await op('/login/second-factor/totp', { code: '123456', rememberFactor: true });
  assert.strictEqual(answer.status, 200);
  assert.strictEqual(answer.body.value.status, 'signedIn');
  const cookie = jar.get(rfName)!;
  assert.deepEqual({ ...cookie.options }, { path: '/', secure: true, httpOnly: true, sameSite: 'strict', maxAge: cookie.options!.maxAge });
  assert.closeTo(cookie.options!.maxAge as number, 7 * 86_400, 5);
  assert.notInclude(cookie.value, secret, 'the cookie holds ciphertext, not the secret');
  const opened = await held();
  assert.strictEqual(opened!.s, secret);
  assert.closeTo(opened!.e, Date.now() + 7 * 86_400_000, 5000);
  // The page never sees it: not the answer, not the state, not a stored record (receipts, jar, pending).
  assert.notInclude(JSON.stringify(answer.body), secret);
  assert.notInclude(JSON.stringify(await state()), secret);
  assert.notInclude(JSON.stringify(await withContext((context) => context)), secret);
  for (const record of store.records.values()) assert.notInclude(Array.from(record.sealed, (byte) => String.fromCharCode(byte)).join(''), secret);
  assert.isFalse(await withContext((context) => Object.keys(context.cookies).some((name) => name.endsWith('rf'))), 'the host cookie never enters the jar');
  // It is sent to the host as the header only on the calls that present it, never as a Cookie.
  for (const request of requests) assert.notInclude(request.headers.get('cookie') ?? '', 'rf=');
  // A sign-out ends the session and keeps the device's factor.
  await op('/session/sign-out');
  assert.strictEqual((await held())?.s, secret, 'the factor outlives the session');
});

const noGrant = () => stateAnswer({ access: { zone: null, reason: null, rememberedFactor: { active: false, expiresAt: null, scope: null }, relaxations: [] } });
test('an offer followed by a sign-in with no grant (the host skipped it) is no error, writes no cookie and shows nothing remembered', async () => {
  const { op, jar, held, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [offered()],
    'POST /auth/identity/login/browser/second-factor/totp': [grant()],
    'GET /auth/identity/state': [noGrant(), noGrant(), noGrant()],
  });
  assert.isTrue((await op('/login/password', password)).body.value.rememberFactorOffered);
  const answer = await op('/login/second-factor/totp', { code: '123456', rememberFactor: true });
  assert.deepEqual([answer.status, answer.body.value.status], [200, 'signedIn']);
  assert.isFalse(jar.has(rfName));
  assert.isUndefined(await held());
  const shown = await state();
  assert.isUndefined(shown.rememberFactorOffered);
  assert.strictEqual(shown.identity?.access?.rememberedFactor?.active, false, JSON.stringify(shown));
});

test('a grant from a login that did not issue one leaves the cookie as it was, and a host cookie on another answer is never taken', async () => {
  const { op, held, jar } = setup({
    'GET /auth/session/browser/context': [contextAnswer(), contextAnswer()],
    'POST /auth/identity/login/browser/password': [grant([tasselliRememberedFactorCookie({ secret: other })]), offered()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  // A primary login answer that carries the cookie (a host that issued without a second factor) is a login answer too.
  assert.strictEqual((await op('/login/password', password)).status, 200);
  assert.strictEqual((await held())?.s, other);
  const before = jar.get(rfName)!.value;
  assert.strictEqual((await op('/login/password', password)).status, 200);
  assert.strictEqual(jar.get(rfName)!.value, before, 'a second factor request issues nothing');
});

test('a malformed remembered factor cookie on a login answer fails the call and keeps nothing', async () => {
  for (const bad of [tasselliCookie(`${prefix}rf`, 'short', { maxAge: 600, sameSite: 'Strict' }), tasselliCookie(`${prefix}rf`, secret, { sameSite: 'Strict' }), tasselliCookie(`${prefix}rf`, secret, { maxAge: 600, httpOnly: false })]) {
    const { op, jar } = setup({
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/identity/login/browser/password': [offered()],
      'POST /auth/identity/login/browser/second-factor/totp': [grant([bad])],
    });
    await op('/login/password', password);
    const answer = await op('/login/second-factor/totp', { code: '123456', rememberFactor: true });
    assert.deepEqual([answer.status, answer.body.code], [502, 'Bff.InvalidBackendResponse'], bad);
    assert.isUndefined(jar.get(rfName));
  }
});

test('a held factor goes out as the header on a primary login, the same on every primary entry, and on the state', async () => {
  const { op, jar, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [grant()],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    'POST /auth/identity/login/browser/email-link/complete': [grant()],
    'POST /auth/identity/login/browser/oidc/complete': [grant()],
  });
  await op('/login/password', password);
  assert.isNull(requests.find((request) => request.url.endsWith('/login/browser/password'))!.headers.get(header), 'a device with none sends none');
  // The device now holds one.
  const sealed = await (await import('../../tasselli-bff/src/internal/crypto.ts')).sealRemembered(stateKey, { s: secret, e: Date.now() + 86_400_000 });
  jar.set(rfName, { value: sealed, options: {} });
  await withContext(() => undefined);
  await op('/login/password', password);
  await op('/login/email-link/complete', { token: `${'s'.repeat(21)}g.${'t'.repeat(42)}w` });
  await op('/login/oidc/complete', {});
  const sent = (suffix: string) => requests.filter((request) => request.url.endsWith(suffix)).map((request) => request.headers.get(header));
  assert.deepEqual(sent('/login/browser/password'), [null, secret]);
  assert.deepEqual(sent('/login/browser/email-link/complete'), [secret]);
  assert.deepEqual(sent('/login/browser/oidc/complete'), [secret]);
  assert.deepEqual(sent('/identity/state'.replace('/identity', '/auth/identity')).filter((value) => value !== null), [secret, secret], 'the state read presents it');
  const second = await Promise.all(requests.filter((request) => request.url.includes('/second-factor/')).map((request) => request.headers.get(header)));
  assert.deepEqual(second, []);
});

test('against a host without the remembered factor a login, the state and a sign-out send no header and set no cookie', async () => {
  const { op, jar, requests, held, state } = setup({
    'GET /auth/session/browser/context': [contextAnswer(), contextAnswer()],
    'POST /auth/identity/login/browser/password': [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['totp'] }))],
    'POST /auth/identity/login/browser/second-factor/totp': [grant()],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
    'POST /auth/session/browser/logout': [tasselliSessionResponse(null, { cookies: [] })],
  });
  const first = await op('/login/password', password);
  assert.deepEqual(Object.keys(first.body.value).sort(), ['expiresAt', 'methods', 'status']);
  assert.strictEqual((await op('/login/second-factor/totp', { code: '123456' })).body.value.status, 'signedIn');
  assert.strictEqual((await state()).status, 'authenticated');
  await op('/session/sign-out');
  assert.isAbove(requests.length, 3);
  for (const request of requests) assert.isNull(request.headers.get(header), request.url);
  assert.isFalse(jar.has(rfName), 'no cookie of the Kit for a factor the host never issued');
  assert.isUndefined(await held());
});

test('sign out other devices presents the held factor and keeps the cookie; sign out everywhere drops it, through the session and through the elevation', async () => {
  const sealed = await (await import('../../tasselli-bff/src/internal/crypto.ts')).sealRemembered(stateKey, { s: secret, e: Date.now() + 86_400_000 });
  const proof = (context: Ctx) => void (context.stepUp = { token: 'proof-rv', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') });
  // Through the elevation (the ceremonies).
  {
    const { op, jar, requests, withContext } = setup({
      'GET /auth/session/browser/context': [contextAnswer()],
      'POST /auth/session/browser/revoke-others': [tasselliSessionResponse(null)],
      'POST /auth/session/browser/revoke-all': [tasselliSessionResponse(null, { cookies: [] })],
    });
    jar.set(rfName, { value: sealed, options: {} });
    await withContext(signedIn);
    await withContext(proof);
    assert.strictEqual((await op('/session/revoke-others')).status, 200);
    assert.strictEqual(requests.at(-1)!.headers.get(header), secret, 'the host keeps the grant this device presents');
    assert.isTrue(jar.has(rfName), 'the other devices lost theirs, this one did not');
    await withContext(proof);
    assert.strictEqual((await op('/session/revoke-all')).status, 200);
    assert.strictEqual(requests.at(-1)!.headers.get(header), null, 'every grant is revoked: nothing to keep');
    assert.isFalse(jar.has(rfName), 'the host revoked every grant, so the cookie goes');
  }
  // Through the session alone.
  {
    const layer = createContextLayer({ config, store: memoryContextStore() });
    const seen: Array<string | null> = [];
    const fake = fakeSend(async (request) => {
      seen.push(request.headers.get(header));
      return tasselliSessionResponse(null, { cookies: [] });
    });
    const direct = createSession({ layer, transport: { config, send: fake.send, routes: [...ceremonyTable().routes] } });
    const event = requestEvent({ cookies: { [rfName]: sealed } });
    await layer.withContext(event, async (context) => {
      signedIn(context);
      await direct.revokeOthers(event, context);
      assert.deepEqual(event.cookieWrites.filter((item) => item.name === rfName), [], 'revokeOthers leaves the cookie');
      await direct.revokeAll(event, context);
    });
    assert.deepEqual(seen, [secret, null]);
    assert.isTrue(event.cookieWrites.some((item) => item.name === rfName && (item.value === undefined || item.value === '')), 'revokeAll drops the cookie');
  }
});

test('a lapsed, forged or foreign cookie presents nothing', async () => {
  const { op, jar, requests } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/identity/login/browser/password': [offered(), offered(), offered()],
  });
  const { sealFlow, sealRemembered } = await import('../../tasselli-bff/src/internal/crypto.ts');
  const cases = {
    lapsed: await sealRemembered(stateKey, { s: secret, e: Date.now() - 1 }),
    'another key': await sealRemembered('r'.padEnd(43, '01234'), { s: secret, e: Date.now() + 60_000 }),
    'a flow cookie': await sealFlow(stateKey, { s: secret, e: Date.now() + 60_000 }),
    'a malformed secret': await sealRemembered(stateKey, { s: 'short', e: Date.now() + 60_000 }),
    'plain text': secret,
  };
  for (const [label, value] of Object.entries(cases)) {
    jar.set(rfName, { value, options: {} });
    await op('/login/password', password);
    assert.isNull(requests.at(-1)!.headers.get(header), label);
    await op('/session/sign-out');
  }
});

test('a request refused for a second factor (a tenant entry) suppresses the factor for the next primary login only, for 5 minutes', async () => {
  const refused = () => tasselliErrorResponse('Authentication.MfaLoginRequired', { status: 401 });
  const { op, jar, requests, withContext, held } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'PATCH /auth/identity/factors/f-1': [refused()],
    'POST /auth/identity/login/browser/password': [offered(), offered()],
    'GET /auth/identity/state': [stateAnswer()],
  });
  const sealed = await (await import('../../tasselli-bff/src/internal/crypto.ts')).sealRemembered(stateKey, { s: secret, e: Date.now() + 86_400_000 });
  jar.set(rfName, { value: sealed, options: {} });
  await withContext(signedIn);
  // A remembered session that a tenant does not accept is refused at the entry with MfaLoginRequired.
  const before = Date.now();
  const entry = await op('/factors/rename', { factorId: 'f-1', name: 'Phone' }, { method: 'POST' });
  assert.isAbove(entry.status, 399);
  const marked = await held();
  assert.strictEqual(marked!.s, secret, 'the factor stays');
  assert.isAbove(marked!.k!, before);
  assert.isAtMost(marked!.k!, Date.now() + 5 * 60_000, 'about one sign-in, not half an hour');
  // The login that follows leaves it out, in the body and the header.
  await op('/login/password', password);
  const first = requests.filter((request) => request.url.endsWith('/login/browser/password'))[0]!;
  assert.deepEqual([(await first.clone().json()).useRememberedFactor, first.headers.get(header)], [false, null]);
  // It answered: the suppression ends and the factor is presented again.
  assert.isUndefined((await held())!.k);
  await op('/login/password', password);
  const second = requests.filter((request) => request.url.endsWith('/login/browser/password'))[1]!;
  assert.deepEqual(['useRememberedFactor' in (await second.clone().json()), second.headers.get(header)], [false, secret]);
});

test('a refresh refused with MfaLoginRequired leaves the next primary login presenting the factor', async () => {
  const { op, jar, requests, withContext, held } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'POST /auth/session/browser/refresh': [tasselliErrorResponse('Authentication.MfaLoginRequired', { status: 401 })],
    'POST /auth/identity/login/browser/password': [offered()],
  });
  const sealed = await (await import('../../tasselli-bff/src/internal/crypto.ts')).sealRemembered(stateKey, { s: secret, e: Date.now() + 86_400_000 });
  jar.set(rfName, { value: sealed, options: {} });
  await withContext((context) => {
    signedIn(context);
    context.cookies[`${prefix}access`]!.expiresAt = Date.now() - 1;
  });
  // A host rule or a grant that no longer holds: a login with a good grant meets the first, and the host ignores the second.
  const lapsed = await op('/factors/rename', { factorId: 'f-1', name: 'Phone' }, { method: 'POST' });
  assert.isAbove(lapsed.status, 399);
  assert.isUndefined((await held())!.k);
  await op('/login/password', password);
  const login = requests.filter((request) => request.url.endsWith('/login/browser/password'))[0]!;
  assert.deepEqual(['useRememberedFactor' in (await login.clone().json()), login.headers.get(header)], [false, secret]);
});

test('forgetting this device presents the factor with no proof and drops the cookie; forgetting all sends a held proof and presents none', async () => {
  const { op, jar, requests, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'DELETE /auth/identity/remembered-factors': [tasselliSuccessResponse({ revoked: 1 })],
    'DELETE /auth/identity/remembered-factors/all': [tasselliSuccessResponse({ revoked: 3 })],
    'GET /auth/identity/state': [stateAnswer(), stateAnswer()],
  });
  const proof = (context: Ctx) => void (context.stepUp = { token: 'proof-rf', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') });
  const sealed = await (await import('../../tasselli-bff/src/internal/crypto.ts')).sealRemembered(stateKey, { s: secret, e: Date.now() + 86_400_000 });
  jar.set(rfName, { value: sealed, options: {} });
  await withContext(signedIn);
  const one = await op('/remembered-factors/forget', {}, { method: 'DELETE' });
  assert.deepEqual([one.status, one.body.value], [200, { revoked: 1 }]);
  const forget = requests.find((request) => request.method === 'DELETE')!;
  assert.deepEqual([forget.headers.get(header), forget.headers.get('x-tasselli-step-up')], [secret, null]);
  assert.isUndefined(jar.get(rfName), 'the cookie of this device is gone');
  jar.set(rfName, { value: sealed, options: {} });
  await withContext(proof);
  const all = await op('/remembered-factors/forget-all', {}, { method: 'DELETE' });
  assert.deepEqual([all.status, all.body.value], [200, { revoked: 3 }]);
  const every = requests.filter((request) => request.method === 'DELETE')[1]!;
  assert.deepEqual([every.headers.get(header), every.headers.get('x-tasselli-step-up')], [null, 'proof-rf']);
  assert.isUndefined(jar.get(rfName));
});

test('a forget the host refuses keeps the cookie, and an older host that has no route answers its 404 as it is', async () => {
  const { op, jar, withContext } = setup({
    'GET /auth/session/browser/context': [contextAnswer()],
    'DELETE /auth/identity/remembered-factors': [tasselliErrorResponse('Authentication.NotFound', { status: 404 })],
    'GET /auth/identity/state': [stateAnswer()],
  });
  const sealed = await (await import('../../tasselli-bff/src/internal/crypto.ts')).sealRemembered(stateKey, { s: secret, e: Date.now() + 86_400_000 });
  jar.set(rfName, { value: sealed, options: {} });
  await withContext(signedIn);
  assert.strictEqual((await op('/remembered-factors/forget', {}, { method: 'DELETE' })).status, 404);
  assert.isDefined(jar.get(rfName));
});

test('the entries that name the remembered factor are checked at construction', () => {
  const fails = (entry: CeremonyEntry) => assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': entry } }), TypeError);
  const login: CeremonyEntry = { ...tasselliCeremonies['/login/password']! };
  fails({ ...login, rememberedFactor: 'forget' });
  fails({ ...login, kind: 'write', access: 'session', rememberedFactor: 'login' });
  fails({ ...tasselliCeremonies['/login/second-factor/totp']!, rememberedFactor: 'login' });
  fails({ ...tasselliCeremonies['/factors/remove']!, method: 'POST', rememberedFactor: 'forget' });
  fails({ ...login, fields: { ...login.fields, rememberFactor: field.flag() } });
  fails({ ...tasselliCeremonies['/login/second-factor/recovery']!, fields: { code: field.text(64), rememberFactor: field.flag({ optional: true }) } });
  fails({ ...tasselliCeremonies['/login/second-factor/totp']!, fields: { code: field.text(64), rememberFactor: field.text(5) } });
  assert.doesNotThrow(() => ceremonyTable());
  assert.strictEqual(sealedContext().takeRememberedFactor !== undefined, true);
});

test('a factor sealed under the previous state key is still held, and under any other key it is none', async () => {
  const { sealRemembered } = await import('../../tasselli-bff/src/internal/crypto.ts');
  const expiresAt = Date.now() + 60_000;
  const event = requestEvent({ cookies: { [rfName]: await sealRemembered(stateKey, { s: secret, e: expiresAt }) } });
  const next = { contextCookie: '__Host-app-context', key: 'n'.padEnd(43, '01234') };
  assert.deepEqual(await readRememberedFactor(event, { ...next, previousKey: stateKey }), { secret, expiresAt });
  assert.isUndefined(await readRememberedFactor(event, next));
  assert.isUndefined(await readRememberedFactor(event, { ...next, previousKey: 'r'.padEnd(43, '01234') }));
});
