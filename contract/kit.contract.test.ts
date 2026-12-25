// The Kit's BFF, composed with createBff as a product composes it, against a running Tasselli 0.34, 0.33 or 0.32 host
// (contract/tasselli-host). Started by `npm run test:contract`, which sets the CONTRACT_* variables.
import { createHash, createHmac, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, assert, test, vi } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable, emailConfirmation, emailConfirmationOperation, field, oidcBegin, oidcNative, oidcResume, passkeyIdentifierLogin, providerReauthentication, tasselliCeremonies } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { tasselliLinkToken } from '@tasselli/sveltekit-bff/links';
import { defineProductContext, type IdentityEventInfo, type KitContext } from '@tasselli/sveltekit-bff/context';
import { AppError, createTransport, errorResponse } from '@tasselli/sveltekit-bff/transport';
import { defineProvider } from '@tasselli/sveltekit-bff/providers';
import { createHoneypotHandle } from '@tasselli/sveltekit-bff/honeypot';
import { openUpstreamSocket } from '@tasselli/sveltekit-bff/node-server';
import { createRealtime, realtimeSinkKey, realtimeSinkVersion, type RealtimeAdmission } from '@tasselli/sveltekit-bff/realtime';
import {
  tasselliAuthenticationState,
  tasselliErrorBody,
  tasselliGrantCookies,
  tasselliLoginSignedIn,
  tasselliSessionContext,
  tasselliSessionErrorResponse,
  memoryContextStore,
  requestEvent,
} from '@tasselli/sveltekit-bff/testing';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = setting('CONTRACT_BACKEND');
const publicOrigin = setting('CONTRACT_PUBLIC_ORIGIN');
const bffSecret = setting('CONTRACT_BFF_SECRET');
const login = setting('CONTRACT_LOGIN');
const password = setting('CONTRACT_PASSWORD');
const contextCookie = '__Host-app-context';
const flowCookie = `${contextCookie}-oidc`;
const prefix = '__Host-tasselli-';
const stateKey = randomBytes(32).toString('base64url');
// Tasselli's fixed callback for runtime providers (ExternalLoginBridge, 0.30 and later).
const externalCallback = '/auth/external/callback';

const config = defineBffConfig(
  () => ({
    publicOrigin,
    // The Kit requires an HTTPS backend origin; the send port below reaches the host on the loopback address.
    backendOrigin: 'https://api.contract.test',
    bffSecret,
    locales: ['en'],
    baseLocale: 'en',
    // runtime-disabled is offered, so the host and not the Kit refuses its sign-in; runtime-broken is not, and can be tested.
    providers: ['stub', 'stub-ms', 'stub-apple', 'runtime-query', 'runtime-post', 'runtime-disabled', 'runtime-own', 'runtime-ownpost'],
    stateDirectory: '/var/lib/contract',
    stateKey,
    singleNode: 'true',
  }),
  { sealedContext: true },
);

// Moves the host's clock; the Kit's clock stays real, as when a backend token lapses before the BFF expects it.
async function advanceHostClock(seconds: number) {
  const response = await fetch(`${backend}/contract/test/clock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ advanceSeconds: seconds }),
  });
  assert.equal(response.status, 200);
}

type Profile = { profileId: string; locale: string };
const isProfile = (value: unknown): value is Profile =>
  !!value && typeof value === 'object' && typeof (value as Profile).profileId === 'string' && typeof (value as Profile).locale === 'string';

let counter = 0;
let exchanged: string[] = [];
const requestId = () => `contract-${Date.now()}-${String(++counter).padStart(6, '0')}`;

// One browser: the BFF with its own store, the context cookie and the synchronizer token it was handed.
function browser(options: { contextSameSite?: 'lax' | 'none'; origin?: string; replayElevation?: 'same-proof'; product?: ReturnType<typeof defineProductContext<any>>; shapeState?: (reply: any) => { body: unknown }; admit?: (url: string, method: string) => boolean; clientAddress?: string } = {}) {
  const store = memoryContextStore();
  const { admit } = options;
  const stepUp = { proofLifetimeMs: 60_000, replayElevation: options.replayElevation };
  const bff = createBff<any, Profile>({
    config,
    store,
    stepUp,
    ...(options.contextSameSite ? { contextCookie: { sameSite: options.contextSameSite } } : {}),
    ...(options.product ? { product: options.product } : {}),
    ...(options.shapeState ? { shapeState: options.shapeState } : {}),
    send: () => ({
      origin: options.origin ?? backend,
      fetch: traced,
      ...(admit && {
        dispatch(url, init, notDispatched) {
          const admitted = admit(url.href, init.method ?? 'GET');
          if (admitted === false) return notDispatched;
          if (admitted !== true) throw new TypeError('The dispatch gate must return a boolean.');
          return traced(url, init);
        },
      }),
    }),
    routes: [
      { method: 'GET', path: /^\/contract\/orders$/ },
      { method: 'POST', path: /^\/contract\/orders\/(?:approve|cancel)$/ },
      { method: 'GET', path: /^\/contract\/external\/runtime-[a-z]+\/test$/ },
      { method: 'POST', path: /^\/contract\/customers\/route$/, errorFields: true },
      { method: 'POST', path: /^\/contract\/customers\/route-plain$/ },
    ],
    // The product's profile rides in the state's product slot; it must belong to the signed-in subject.
    stateProduct: (value) => (isProfile(value) ? value : undefined),
    stateCheck: (identity) => identity.product?.profileId === identity.userId,
    stateView: (identity) => ({ factors: identity.mfa.allowedFactors, securityReset: identity.password?.changeRequired === true }),
    preferredLocale: (profile) => profile?.locale,
    // The host's stub provider; its authorization endpoint is never opened, the test signs in there itself.
    providers: [
      defineProvider({ id: 'stub', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'stub-ms', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'stub-apple', authorizeHosts: ['idp.contract.test'] }),
      // Tasselli 0.30 runtime providers on the fixed callback, one by query and one by form_post.
      defineProvider({ id: 'runtime-query', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'runtime-post', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'runtime-disabled', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'runtime-broken', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'runtime-own', authorizeHosts: ['idp.contract.test'] }),
      defineProvider({ id: 'runtime-ownpost', authorizeHosts: ['idp.contract.test'] }),
    ],
    ceremonies: ceremonyTable({
      entries: {
        '/oidc/stub/begin': oidcBegin({ provider: 'stub', path: '/contract/oidc/begin' }),
        '/oidc/stub-ms/begin': oidcBegin({ provider: 'stub-ms', path: '/contract/oidc/microsoft/begin' }),
        '/oidc/stub-apple/begin': oidcBegin({ provider: 'stub-apple', path: '/contract/oidc/apple/begin' }),
        ...oidcNative({ provider: 'stub', path: '/contract/oidc/native' }),
        '/oidc/stub/link': oidcBegin({ provider: 'stub', path: '/contract/oidc/link/begin', access: 'session', purpose: 'link', returnPath: '/settings/security' }),
        '/oidc/stub/reauth': oidcBegin({ provider: 'stub', path: '/contract/oidc/reauth/begin', access: 'session', purpose: 'reauthenticate', returnPath: '/settings/security' }),
        // Tasselli's own provider reauthentication (0.33 and later), on the same callback as the stub's other flows.
        ...providerReauthentication({ provider: 'stub', returnPath: '/settings/security' }),
        '/oidc/runtime-query/begin': oidcBegin({ provider: 'runtime-query', path: '/contract/external/runtime-query/begin', callbackPath: externalCallback }),
        '/oidc/runtime-post/begin': oidcBegin({ provider: 'runtime-post', path: '/contract/external/runtime-post/begin', callbackPath: externalCallback }),
        '/oidc/runtime-query/link': oidcBegin({ provider: 'runtime-query', path: '/contract/external/runtime-query/link', access: 'session', purpose: 'link', returnPath: '/settings/security', callbackPath: externalCallback }),
        '/oidc/runtime-query/reauth': oidcBegin({ provider: 'runtime-query', path: '/contract/external/runtime-query/reauth', access: 'session', purpose: 'reauthenticate', returnPath: '/settings/security', callbackPath: externalCallback }),
        // Two runtime providers that return on an address of their own (UseOwnCallback): the table names the shared one.
        '/oidc/runtime-own/begin': oidcBegin({ provider: 'runtime-own', path: '/contract/external/runtime-own/begin', callbackPath: externalCallback }),
        '/oidc/runtime-ownpost/begin': oidcBegin({ provider: 'runtime-ownpost', path: '/contract/external/runtime-ownpost/begin', callbackPath: externalCallback }),
        // The test of a runtime provider (Tasselli 0.40), and the sign-in with one that is not enabled.
        '/oidc/runtime-disabled/begin': oidcBegin({ provider: 'runtime-disabled', path: '/contract/external/runtime-disabled/begin', callbackPath: externalCallback }),
        ...Object.fromEntries(
          ['runtime-post', 'runtime-disabled', 'runtime-broken'].map((provider) => [
            `/oidc/${provider}/test`,
            oidcBegin({ provider, path: `/contract/external/${provider}/test`, access: 'session', purpose: 'test', returnPath: '/settings/sign-in', callbackPath: externalCallback }),
          ]),
        ),
        // A product bridge (prepare, begin, resume, external registration) on the host's stand-in routes.
        '/oidc/stub/bridge': oidcBegin({ provider: 'stub', path: '/contract/bridge/stub/begin', prepare: { path: '/contract/bridge/stub/prepare' } }),
        '/oidc/stub-ms/bridge': oidcBegin({ provider: 'stub-ms', path: '/contract/bridge/stub-ms/begin', prepare: { path: '/contract/bridge/stub-ms/prepare' } }),
        '/oidc/resume': oidcResume({ path: '/contract/bridge/resume' }),
        '/oidc/stub/bridge-link': oidcBegin({ provider: 'stub', path: '/contract/bridge/stub/begin', access: 'session', purpose: 'link', prepare: { path: '/contract/bridge/stub/link' } }),
        '/oidc/registration': { kind: 'write', access: 'anonymous', method: 'POST', path: '/contract/bridge/registration', fields: { username: field.text(100) }, flowContinuation: 'continuation', envelope: false },
        '/oidc/registration/complete': { kind: 'login', access: 'anonymous', method: 'POST', path: '/contract/bridge/registration/complete', fields: { token: field.text(6, { pattern: /^[0-9]{6}$/ }) }, requestId: 'step', flowContinuation: 'continuation', envelope: false },
        [emailConfirmationOperation]: emailConfirmation({ path: '/contract/sign-ups/confirm', token: tasselliLinkToken }),
        '/registration/complete': emailConfirmation({ path: '/contract/sign-ups/complete', token: tasselliLinkToken, password: 'password' }),
        // The host's product stand-ins: one route certified idempotent, one not.
        '/notes/add': { kind: 'write', access: 'session', method: 'POST', path: '/contract/notes', fields: { text: field.text(20) }, answer: ['id'], retry: 'idempotent' },
        '/notes/plain': { kind: 'write', access: 'session', method: 'POST', path: '/contract/notes/plain', fields: { text: field.text(20) }, answer: ['id'] },
        // One refused form, with and without the fields of its error.
        '/customers/add': { kind: 'write', access: 'session', method: 'POST', path: '/contract/customers/entry', fields: { name: field.text(100), single: field.flag({ optional: true }) }, errorFields: true },
        '/customers/plain': { kind: 'write', access: 'session', method: 'POST', path: '/contract/customers/entry-plain', fields: { name: field.text(100), single: field.flag({ optional: true }) } },
        // A product's TOTP enrollment that keeps the host's definitive refusal of the proof it sent.
        '/factors/totp/enrollment/strict': { ...tasselliCeremonies['/factors/totp/enrollment']!, keepInvalidProof: true },
        // The host's product begin for a person named first, completed by Tasselli's own passkey login route.
        ...passkeyIdentifierLogin({ begin: { path: '/contract/passkey-login/begin', input: ({ login }) => ({ username: login }) }, complete: { path: '/auth/identity/passkey-login/browser/complete' } }),
      },
    }),
    oidc: { returnPath: '/login/oidc' },
  });
  let id: string | undefined;
  let idSameSite: unknown = 'lax';
  let csrf: string | undefined;
  const writes: string[] = [];
  // Every upstream exchange, for failure messages: method, path, status and the backend code of a refusal.
  const exchanges: string[] = [];
  exchanged = exchanges;
  // The raw answers, for comparing the /testing fixtures with what the host sends.
  const answers: Array<{ method: string; path: string; status: number; headers: Headers; text: string }> = [];

  // An answer the host sent and the network then lost: the host ran the call, the BFF never reads the answer.
  let dropAnswerOf: string | undefined;
  async function traced(input: RequestInfo | URL, init?: RequestInit) {
    const response = await fetch(input, init);
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (dropAnswerOf === path) {
      dropAnswerOf = undefined;
      exchanges.push(`${init?.method ?? 'GET'} ${path} ${response.status} (answer lost)`);
      await response.body?.cancel();
      throw new TypeError('The connection closed before the answer.');
    }
    answers.push({ method: init?.method ?? 'GET', path, status: response.status, headers: response.headers, text: await response.clone().text() });
    let line = `${init?.method ?? 'GET'} ${path} ${response.status}`;
    if (new Headers(init?.headers).has('x-tasselli-step-up')) line = `${line} (proof)`;
    if (response.status >= 400) {
      const text = await response.clone().text();
      line += ` ${/"code":"([^"]+)"/.exec(text)?.[1] ?? ''}`;
    }
    exchanges.push(line);
    return response;
  }

  // The browser's other cookies with their SameSite: a cross-site request (a provider's form_post) carries only the
  // SameSite=None ones, never the Lax context cookie.
  const jar = new Map<string, { value: string; sameSite: unknown }>();

  function event(init: { url?: string; method?: string; headers?: Record<string, string>; body?: string; crossSite?: boolean } = {}) {
    const cookies: Record<string, string> = id && (!init.crossSite || idSameSite === 'none') ? { [contextCookie]: id } : {};
    for (const [name, cookie] of jar) if (!init.crossSite || cookie.sameSite === 'none') cookies[name] = cookie.value;
    return requestEvent({ url: init.url ?? `${publicOrigin}/api/state`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies, ...(options.clientAddress ? { clientAddress: options.clientAddress } : {}) });
  }

  async function send(handler: (event: any) => Response | Promise<Response>, init: Parameters<typeof event>[0] = {}) {
    const request = event(init);
    const response = await handler(request);
    for (const write of request.cookieWrites) {
      writes.push(write.name);
      if (write.name === contextCookie) continue;
      if (write.value === undefined) jar.delete(write.name);
      else jar.set(write.name, { value: write.value, sameSite: write.options?.sameSite });
    }
    const context = request.cookieWrites.filter((write) => write.name === contextCookie).at(-1);
    if (context?.value) {
      id = context.value;
      idSameSite = context.options?.sameSite;
    }
    return response;
  }

  async function state(expected = 200) {
    const response = await send(bff.getState);
    assert.equal(response.status, expected);
    const body = await response.json();
    csrf = body.csrf;
    return body;
  }

  let lastId = '';
  async function op(path: string, body: unknown = {}, options: { requestId?: string; headers?: Record<string, string> } = {}) {
    if (!csrf) await state();
    lastId = options.requestId ?? requestId();
    const response = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': lastId, ...options.headers },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json };
  }

  // Runs product code inside the browser's context, as a BFF route does.
  async function within<T>(action: (event: any, context: KitContext<null>) => Promise<T>): Promise<T> {
    if (!id) await state();
    const request = event({ method: 'POST', url: `${publicOrigin}/api/orders` });
    const result = await bff.layer.withContext(request, (context) => action(request, context));
    for (const write of request.cookieWrites) writes.push(write.name);
    const context = request.cookieWrites.filter((write) => write.name === contextCookie).at(-1);
    if (context?.value) id = context.value;
    return result;
  }

  const context = () => within(async (_event, context) => structuredClone(context));

  async function signIn() {
    const answer = await op('/login/password', { login, password });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.state.status, 'authenticated');
    return answer;
  }

  return { bff, store, send, state, op, within, context, signIn, jar, contextSameSite: () => idSameSite, id: () => id, csrf: () => csrf, lastRequestId: () => lastId, writes, exchanges, answers, dropAnswerOf: (path: string) => void (dropAnswerOf = path) };
}

function held(context: KitContext<null>, name: string): string {
  const cookie = context.cookies[`${prefix}${name}`];
  if (!cookie) assert.fail(`no ${name} cookie is held`);
  return cookie.value;
}

async function failure(action: Promise<unknown>): Promise<AppError> {
  try {
    await action;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  assert.fail('expected an AppError');
}

// The shape of a JSON value: member names and value types, recursively. null matches any type, since a member that
// is null in one answer (no restriction, no elevation) carries an object in another.
function assertSameShape(real: unknown, fixture: unknown, path = 'value') {
  if (real === null || fixture === null) return;
  const kind = (value: unknown) => (Array.isArray(value) ? 'array' : typeof value);
  assert.equal(kind(fixture), kind(real), `${path}: the fixture's type differs from the host's`);
  if (kind(real) !== 'object') return;
  const realObject = real as Record<string, unknown>;
  const fixtureObject = fixture as Record<string, unknown>;
  assert.sameMembers(Object.keys(fixtureObject), Object.keys(realObject), `${path}: the fixture's members differ from the host's`);
  for (const key of Object.keys(realObject)) assertSameShape(realObject[key], fixtureObject[key], `${path}.${key}`);
}

// The attribute names of a Set-Cookie line after its value, in order.
const attributes = (line: string) => line.split(';').slice(1).map((part) => part.trim().split('=')[0]!);

afterEach((context) => {
  vi.useRealTimers();
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

test('a password login signs in and the state reads version 2 through getState', async () => {
  const b = browser();
  const anonymous = await b.state();
  assert.equal(anonymous.status, 'anonymous');
  assert.match(anonymous.csrf, /^[A-Za-z0-9_-]{20,}$/);

  const refused = await b.op('/login/password', { login, password: `${password}-wrong` });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'Authentication.InvalidCredentials');
  assert.equal(refused.body.source, 'backend');

  const before = b.id();
  const answer = await b.signIn();
  assert.notEqual(b.id(), before, 'a sign-in moves the context to a new id');
  assert.notEqual(answer.body.state.csrf, anonymous.csrf, 'a sign-in changes the synchronizer token');

  const state = await b.state();
  assert.equal(state.status, 'authenticated');
  const identity = state.identity;
  assert.equal(identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  assert.equal(identity.authority, 'contract');
  assert.equal(identity.session.assurance, 'primary');
  assert.match(identity.session.id, /^[0-9a-f-]{36}$/);
  // When the session ends, on the clock of the host (Tasselli 0.40).
  const endsLater = Date.parse(identity.session.endsAt) - Date.parse(identity.serverTime);
  if (major > 0 || minor >= 40) assert.isTrue(endsLater > 0 && Date.parse(identity.session.endsAt) <= Date.parse(identity.session.absoluteExpiresAt), `ends ${identity.session.endsAt}, now ${identity.serverTime}`);
  else assert.deepEqual([identity.session.endsAt, identity.serverTime], [undefined, undefined]);
  const quiet = await (await b.send(b.bff.getState, { url: `${publicOrigin}/api/state?renew=false` })).json();
  assert.equal(quiet.identity?.session.id, identity.session.id, 'a read that never renews finds the same session');
  assert.deepEqual(identity.factors, { password: true, totp: false, passkeys: 0, recoveryCodes: false });
  assert.deepEqual(identity.stepUp, { assurance: 'primary', methods: ['primary'] });
  assert.equal(identity.reauthentication.password, true);

  const context = await b.context();
  assert.sameMembers(Object.keys(context.cookies), [`${prefix}access`, `${prefix}refresh`, `${prefix}client`]);
  assert.ok(context.bindingId);
  assert.ok(b.writes.every((name) => name === contextCookie), `the browser got only the context cookie: ${b.writes.join(', ')}`);
});

test('a refresh renews the access cookie and keeps the binding, ahead of expiry and after a lapse', async () => {
  const b = browser();
  await b.signIn();
  const first = await b.context();

  // The receipt of a signed-in write, replayed after the refreshes below.
  const revokeId = requestId();
  const revoked = await b.op('/session/revoke-others', {}, { requestId: revokeId });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

  // Ahead of expiry: the Kit sees the access cookie expire within its margin and refreshes first.
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 45_000 });
  const ahead = await b.within((event, context) => b.bff.session.authenticatedUpstream(event, context, '/contract/orders'));
  assert.equal(ahead.status, 200);
  assert.deepEqual(b.exchanges.slice(-2), ['POST /auth/session/browser/refresh 200', 'GET /contract/orders 200']);
  vi.useRealTimers();
  const second = await b.context();
  assert.notEqual(held(second, 'access'), held(first, 'access'));
  assert.notEqual(held(second, 'refresh'), held(first, 'refresh'));
  assert.equal(second.bindingId, first.bindingId, 'a refresh keeps the binding');

  // After a lapse: the host's token lapsed before the Kit expected it; the state read refreshes once.
  await advanceHostClock(90);
  const state = await b.state();
  assert.equal(state.status, 'authenticated');
  assert.deepEqual(b.exchanges.slice(-3), ['GET /auth/identity/state 401 Authentication.InvalidSession', 'POST /auth/session/browser/refresh 200', 'GET /auth/identity/state 200']);
  const third = await b.context();
  assert.notEqual(held(third, 'access'), held(second, 'access'));
  assert.equal(third.bindingId, first.bindingId, 'a refresh keeps the binding');

  const replay = await b.op('/session/revoke-others', {}, { requestId: revokeId });
  assert.equal(replay.status, 200, `the receipt replays across refreshes: ${JSON.stringify(replay.body)}`);
  assert.equal(b.exchanges.filter((line) => line.includes('/revoke-others')).length, 1, 'a replay never reaches the backend');
});

test('a step-up write needs a proof; a held proof opens the window, survives a refresh and is spent once', async () => {
  const b = browser();
  await b.signIn();
  // The sign-in grows older than the routes' two minutes, and the access token lapses: the write refreshes first.
  await advanceHostClock(150);

  const none = await failure(b.within((event, context) => b.bff.elevation.stepUpWrite(event, context, '/contract/orders/approve', {}, { method: 'POST' })));
  assert.equal(none.code, 'Bff.StepUpRequired');
  assert.equal(none.status, 409);

  const proof = await b.op('/reauthentication/password', { password });
  assert.equal(proof.status, 200, JSON.stringify(proof.body));
  assert.notProperty(proof.body.value ?? {}, 'proof', 'the proof never reaches the browser');
  const held = await b.context();
  assert.ok(held.stepUp && !held.stepUp.used);

  // The access token lapses at the host while the proof is held: /elevate answers 401, the Kit refreshes the session
  // and never sends that proof again, so the person verifies once more.
  await advanceHostClock(65);
  const lapsed = await failure(b.within((event, context) => b.bff.elevation.stepUpWrite(event, context, '/contract/orders/approve', {}, { method: 'POST' })));
  assert.deepEqual([lapsed.code, lapsed.status], ['Bff.StepUpRequired', 409]);
  assert.deepEqual(b.exchanges.slice(-2), ['POST /auth/session/browser/elevate 401 Authentication.InvalidSession', 'POST /auth/session/browser/refresh 200']);
  assert.equal(b.exchanges.filter((line) => line.startsWith('POST /auth/session/browser/elevate')).length, 1, 'the proof went once');
  assert.isUndefined((await b.context()).stepUp);

  await b.op('/reauthentication/password', { password });
  const approved = await b.within((event, context) => b.bff.elevation.stepUpWrite<{ value: { approved: boolean } }>(event, context, '/contract/orders/approve', {}, { method: 'POST' }));
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.data.value, { approved: true });
  assert.deepEqual(b.exchanges.slice(-2), ['POST /auth/session/browser/elevate 200', 'POST /contract/orders/approve 200']);
  const elevated = await b.context();
  assert.ok(elevated.elevatedUntil && elevated.elevatedUntil > Date.now(), 'the elevation window is recorded');
  assert.isUndefined(elevated.stepUp, 'the redeemed proof is dropped');
  const state = await b.state();
  assert.ok(state.identity.session.elevation, 'the state reports the window');

  // The host treats the proof that opened the live window as idempotent. A different proof is refused.
  await b.within(async (event, context) => {
    b.bff.elevation.holdProof(context, { proof: 'unissued-contract-proof' }, event);
  });
  const refusedElevation = await failure(b.within((event, context) => b.bff.elevation.stepUpWrite(event, context, '/contract/orders/approve', {}, { keepInvalidElevationProof: true })));
  assert.deepEqual([refusedElevation.code, refusedElevation.status, refusedElevation.source], ['Authentication.InvalidProof', 400, 'backend']);
  assert.equal(b.exchanges.at(-1), 'POST /auth/session/browser/elevate 400 Authentication.InvalidProof');
  assert.isUndefined((await b.context()).stepUp);
  assert.isUndefined((await b.context()).elevatedUntil);
  assert.ok((await b.state()).identity.session.elevation, 'the host still owns the valid window');

  // The window covers the next write on a route that takes it, without a proof.
  const again = await b.within((event, context) => b.bff.elevation.stepUpWrite<{ value: { approved: boolean } }>(event, context, '/contract/orders/approve', {}, { method: 'POST' }));
  assert.deepEqual(again.data.value, { approved: true });

  // A route that refuses the window needs a proof in the header.
  const refused = await failure(b.within((event, context) => b.bff.elevation.stepUpWrite(event, context, '/contract/orders/cancel', {}, { method: 'POST' })));
  assert.equal(refused.code, 'Bff.StepUpRequired');
  assert.ok((await b.context()).freshProof, 'the next proof goes in the header');

  await b.op('/reauthentication/password', { password });
  const cancelled = await b.within((event, context) => b.bff.elevation.stepUpWrite<{ value: { cancelled: boolean } }>(event, context, '/contract/orders/cancel', {}, { method: 'POST' }));
  assert.deepEqual(cancelled.data.value, { cancelled: true });
  assert.equal(b.exchanges.at(-1), 'POST /contract/orders/cancel 200 (proof)');

  const spent = await failure(b.within((event, context) => b.bff.elevation.stepUpWrite(event, context, '/contract/orders/cancel', {}, { method: 'POST' })));
  assert.equal(spent.code, 'Bff.StepUpRequired', 'a proof is redeemed once');
});

const elevateUrl = '/auth/session/browser/elevate';
const stateUrl = '/auth/identity/state';
const approvalUrl = '/contract/orders/approve';

async function elevationEffects(): Promise<{ consumptions: number; approvals: number }> {
  const response = await fetch(new URL('/contract/test/elevation-effects', backend));
  assert.equal(response.status, 200);
  return response.json();
}

test('the 0.29 host returns the original window for the same proof while it is live', async () => {
  const b = browser();
  const other = browser();
  await b.signIn();
  await other.signIn();
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const original = (await b.context()).stepUp!.token;
  const direct = (proof: string, client = b) => client.within((event, context) =>
    client.bff.session.authenticatedUpstream<{ session: { elevatedUntil: string } }>(event, context, elevateUrl, {
      method: 'POST', body: { proof }, proof: { value: proof },
    }));
  const before = await elevationEffects();
  const first = await direct(original);
  assert.equal(first.status, 200);
  const until = first.data.session.elevatedUntil;
  assert.isAbove(Date.parse(until), Date.now());
  await advanceHostClock(1);
  const replay = await direct(original);
  assert.equal(replay.status, 200);
  assert.equal(replay.data.session.elevatedUntil, until);
  assert.deepEqual(await elevationEffects(), { ...before, consumptions: before.consumptions + 1 });
  assert.equal((await failure(direct(original, other))).code, 'Authentication.InvalidProof');
  const originalContext = await b.context();
  const wrongBinding = await failure(other.within((event, context) => {
    context.cookies[`${prefix}access`] = originalContext.cookies[`${prefix}access`]!;
    delete context.cookies[`${prefix}refresh`];
    return other.bff.session.authenticatedUpstream(event, context, elevateUrl, {
      method: 'POST', body: { proof: original }, proof: { value: original },
    });
  }));
  assert.deepEqual([wrongBinding.status, wrongBinding.code], [401, 'Authentication.InvalidSession']);

  const spent = await failure(b.within((event, context) =>
    b.bff.session.authenticatedUpstream(event, context, '/contract/orders/cancel', {
      method: 'POST', body: {}, proof: { value: original, header: 'X-Tasselli-Step-Up' },
    })));
  assert.equal(spent.code, 'Authentication.InvalidProof');

  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const replacement = (await b.context()).stepUp!.token;
  const second = await direct(replacement);
  assert.equal(second.status, 200);
  assert.notEqual(second.data.session.elevatedUntil, until);
  assert.equal((await failure(direct(original))).code, 'Authentication.InvalidProof');
  await advanceHostClock(301);
  await b.state(); // Renew the access token so expiry is decided by the elevation endpoint.
  assert.equal((await failure(direct(replacement))).code, 'Authentication.InvalidProof');
  assert.deepEqual(await elevationEffects(), { ...before, consumptions: before.consumptions + 2 });
});

type Loss = 'none' | 'before-host' | 'both-before-host' | 'after-commit' | 'late-commit' | 'protected-answer' | 'state-unavailable';

async function withElevationProxy(loss: Loss, exercise: (origin: string, observed: {
  attempts: string[];
  forwarded: string[];
  windows: string[];
  afterState?: () => void;
  beforeFirstElevation?: () => Promise<void>;
}) => Promise<void>) {
  const observed: Parameters<typeof exercise>[1] = { attempts: [], forwarded: [], windows: [] };
  let first = true;
  let delayed: (() => Promise<Response>) | undefined;
  const server = createServer(async (request, response) => {
    try {
      const path = request.url!;
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined && !['host', 'connection', 'content-length', 'transfer-encoding'].includes(name)) {
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
      }
      const forward = async () => {
        observed.forwarded.push(path);
        const answer = await fetch(new URL(path, backend), { method: request.method, headers, ...(chunks.length && { body: Buffer.concat(chunks) }) });
        if (path === elevateUrl && answer.ok) observed.windows.push((await answer.clone().json()).session.elevatedUntil);
        return answer;
      };
      observed.attempts.push(path);
      if (path === elevateUrl && loss === 'both-before-host') {
        first = false;
        response.destroy();
        return;
      }
      if (path === elevateUrl && first) {
        first = false;
        await observed.beforeFirstElevation?.();
        if (loss === 'before-host' || loss === 'state-unavailable' || loss === 'late-commit') {
          if (loss === 'late-commit') delayed = forward;
          response.destroy();
          return;
        }
        if (loss === 'after-commit') {
          await (await forward()).body?.cancel();
          response.destroy();
          return;
        }
      }
      if (path === stateUrl && !first && loss === 'state-unavailable') {
        response.writeHead(503).end();
        return;
      }
      if (path === elevateUrl && delayed) {
        // The first state read has already seen the empty window. Let the first request commit
        // while the replay is in flight, before forwarding the replay to the host.
        await (await delayed()).body?.cancel();
        delayed = undefined;
      }
      const answer = await forward();
      if (path === stateUrl && !first) observed.afterState?.();
      if (path === approvalUrl && loss === 'protected-answer') {
        await answer.body?.cancel();
        response.destroy();
        return;
      }
      for (const [name, value] of answer.headers) {
        if (!['set-cookie', 'connection', 'transfer-encoding', 'content-encoding', 'content-length'].includes(name)) response.setHeader(name, value);
      }
      response.setHeader('set-cookie', answer.headers.getSetCookie());
      response.writeHead(answer.status).end(Buffer.from(await answer.arrayBuffer()));
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await exercise(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, observed);
  } finally {
    const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    server.closeAllConnections();
    await closed;
  }
}

const proxyCases = [
  { name: 'replays one lost request', loss: 'before-host', attempts: 2, host: 1, reads: 1, effects: 1, consumed: 1 },
  { name: 'reports two lost exchanges as unavailable', loss: 'both-before-host', attempts: 2, host: 0, reads: 2, effects: 0, consumed: 0, error: 'Bff.BackendUnavailable', status: 503 },
  { name: 'reconciles a replay refused by the host', loss: 'before-host', attempts: 2, host: 1, reads: 2, effects: 0, consumed: 0, error: 'Bff.StepUpRequired', invalid: true },
  { name: 'reconciles a lost committed answer', loss: 'after-commit', attempts: 1, host: 1, reads: 1, effects: 1, consumed: 1 },
  { name: 'reuses the late-committed window', loss: 'late-commit', attempts: 2, host: 2, reads: 1, effects: 1, consumed: 1 },
  { name: 'one protected effect when its answer is lost', loss: 'protected-answer', attempts: 1, host: 1, reads: 0, effects: 1, consumed: 1, error: 'Bff.BackendUnavailable' },
  { name: 'keeps the original failure when state is unavailable', loss: 'state-unavailable', attempts: 1, host: 0, reads: 0, effects: 0, consumed: 0, error: 'Bff.BackendUnavailable' },
  { name: 'rejects a changed binding', loss: 'before-host', attempts: 1, host: 0, reads: 1, effects: 0, consumed: 0, error: 'Bff.StepUpRequired', mutate: (context: KitContext<null>) => { context.bindingId = 'replacement-binding'; } },
  { name: 'rejects an expired held proof', loss: 'before-host', attempts: 1, host: 0, reads: 1, effects: 0, consumed: 0, error: 'Bff.StepUpRequired', mutate: (context: KitContext<null>) => {
    vi.spyOn(Date, 'now').mockReturnValue(context.stepUp!.expiresAt);
  } },
  { name: 'default off sends no replay', loss: 'before-host', attempts: 1, host: 0, reads: 1, effects: 0, consumed: 0, error: 'Bff.StepUpRequired', off: true },
] as const;

for (const scenario of proxyCases) {
  test(`real-host elevation proxy: ${scenario.name}`, async () => {
    await withElevationProxy(scenario.loss, async (origin, observed) => {
      const b = browser({ origin, replayElevation: 'off' in scenario ? undefined : 'same-proof' });
      await b.signIn();
      assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
      const before = await elevationEffects();
      observed.attempts.length = 0;
      observed.forwarded.length = 0;
      const write = b.within((event, context) => {
        if ('mutate' in scenario) observed.afterState = () => scenario.mutate(context);
        if ('invalid' in scenario) b.bff.elevation.holdProof(context, { proof: 'unissued-contract-proof' }, event);
        return b.bff.elevation.stepUpWrite(event, context, approvalUrl, {}, { keepInvalidElevationProof: true });
      });
      try {
        if ('error' in scenario) {
          const error = await failure(write);
          assert.equal(error.code, scenario.error);
          if ('status' in scenario) {
            assert.equal(error.status, scenario.status);
            assert.equal(error.source, 'bff');
            assert.isTrue((await b.context()).stepUp?.used);
          }
        }
        else {
          assert.equal((await write).status, 200);
          assert.isAbove(Date.parse(observed.windows[0]!), Date.now());
          assert.equal((await b.context()).elevatedUntil, Date.parse(observed.windows[0]!));
        }
      } finally {
        vi.restoreAllMocks();
      }
      assert.equal(observed.attempts.filter((path) => path === elevateUrl).length, scenario.attempts);
      assert.equal(observed.forwarded.filter((path) => path === elevateUrl).length, scenario.host);
      assert.equal(observed.attempts.filter((path) => path === stateUrl).length, scenario.loss === 'state-unavailable' ? 1 : scenario.reads);
      assert.equal(observed.forwarded.filter((path) => path === stateUrl).length, scenario.reads);
      assert.equal(observed.forwarded.filter((path) => path === approvalUrl).length, scenario.effects);
      assert.equal(observed.windows.length, 'invalid' in scenario ? 0 : scenario.host);
      if ('invalid' in scenario) assert.include(b.exchanges, `POST ${elevateUrl} 400 Authentication.InvalidProof`);
      if (scenario.loss === 'late-commit') assert.equal(observed.windows[0], observed.windows[1]);
      assert.deepEqual(await elevationEffects(), { consumptions: before.consumptions + scenario.consumed, approvals: before.approvals + scenario.effects });
    });
  });
}

for (const scenario of ['opt-in', 'default', 'already renewed', 'write answer lost'] as const) {
  test(`real-host elevation lapse: ${scenario}`, async () => {
    await withElevationProxy(scenario === 'write answer lost' ? 'protected-answer' : 'none', async (origin, observed) => {
      const b = browser({ origin, replayElevation: scenario === 'default' ? undefined : 'same-proof' });
      await b.signIn();
      assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
      const before = await elevationEffects();
      const from = b.exchanges.length;
      const refresh = '/auth/session/browser/refresh';
      observed.beforeFirstElevation = () => advanceHostClock(61);
      const write = b.within((event, context) => {
        const access = context.cookies[`${prefix}access`]!;
        access.expiresAt = Date.now() + (scenario === 'already renewed' ? 20_000 : 60_000);
        return b.bff.elevation.stepUpWrite(event, context, approvalUrl, {});
      });
      const lapsed = `POST ${elevateUrl} 401 Authentication.InvalidSession`;
      const renewed = `POST ${refresh} 200`;
      const sent = scenario === 'opt-in' || scenario === 'write answer lost';
      if (scenario === 'opt-in') assert.equal((await write).status, 200);
      else {
        const expected = scenario === 'write answer lost' ? 'Bff.BackendUnavailable'
          : scenario === 'already renewed' ? 'Authentication.InvalidSession' : 'Bff.StepUpRequired';
        assert.equal((await failure(write)).code, expected);
      }
      assert.include(b.exchanges.slice(from), lapsed);
      assert.deepEqual(b.exchanges.slice(from), sent
        ? [lapsed, renewed, `GET ${stateUrl} 200`, `POST ${elevateUrl} 200`,
          ...(scenario === 'write answer lost' ? [] : [`POST ${approvalUrl} 200`])]
        : scenario === 'already renewed' ? [renewed, lapsed] : [lapsed, renewed]);
      assert.equal(observed.forwarded.filter((path) => path === elevateUrl).length, sent ? 2 : 1);
      assert.equal(observed.forwarded.filter((path) => path === approvalUrl).length, sent ? 1 : 0);
      assert.deepEqual(await elevationEffects(), { consumptions: before.consumptions + Number(sent), approvals: before.approvals + Number(sent) });
    });
  });
}

test('local dispatch admission retries elevation before the host receives a single exchange', async () => {
  const attempts: string[] = [];
  const b = browser({
    admit(url, method) {
      if (new URL(url).pathname !== '/auth/session/browser/elevate') return true;
      attempts.push(`${method} ${url}`);
      return attempts.length > 1;
    },
  });
  await b.signIn();
  const proof = await b.op('/reauthentication/password', { password });
  assert.equal(proof.status, 200);
  assert.isNull(proof.body.state.identity.session.elevation);

  const beforeExchange = b.exchanges.length;
  const approved = await b.within((event, context) => b.bff.elevation.stepUpWrite(event, context, '/contract/orders/approve', {}));
  assert.equal(approved.status, 200);
  assert.deepEqual(attempts, Array(2).fill(`POST ${backend}/auth/session/browser/elevate`));
  assert.deepEqual(b.exchanges.slice(beforeExchange), ['POST /auth/session/browser/elevate 200', 'POST /contract/orders/approve 200']);
  const context = await b.context();
  assert.ok(context.elevatedUntil && context.elevatedUntil > Date.now());
  assert.isUndefined(context.stepUp);
});

test('a committed elevation with a lost answer is reconciled without resending the proof', async () => {
  const b = browser();
  await b.signIn();
  const proof = await b.op('/reauthentication/password', { password });
  assert.equal(proof.status, 200, JSON.stringify(proof.body));
  assert.isNull(proof.body.state.identity.session.elevation, 'the host has no open window before the exchange');
  assert.isUndefined((await b.context()).elevatedUntil);

  const beforeExchange = b.exchanges.length;
  b.dropAnswerOf('/auth/session/browser/elevate');
  const approved = await b.within((event, context) => b.bff.elevation.stepUpWrite<{ value: { approved: boolean } }>(event, context, '/contract/orders/approve', {}));
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.data.value, { approved: true });
  assert.deepEqual(b.exchanges.slice(beforeExchange), [
    'POST /auth/session/browser/elevate 200 (answer lost)',
    'GET /auth/identity/state 200',
    'POST /contract/orders/approve 200',
  ]);
  const elevated = await b.context();
  assert.ok(elevated.elevatedUntil && elevated.elevatedUntil > Date.now(), 'the state read records the new window');
  assert.isUndefined(elevated.stepUp);
});

test('a sign-out drops the backend cookies, reads anonymous and rotates the context', async () => {
  const b = browser();
  await b.signIn();
  const signedIn = await b.context();
  // The session as the host sees it, read with the held cookies straight from the host.
  const readState = () =>
    fetch(`${backend}/auth/identity/state`, {
      headers: {
        cookie: `${prefix}access=${held(signedIn, 'access')}; ${prefix}client=${held(signedIn, 'client')}`,
        origin: publicOrigin,
        'x-bff-secret': bffSecret,
        'x-bff-client-ip': '203.0.113.10',
      },
    });
  assert.equal((await readState()).status, 200);
  const before = b.id();
  const csrf = b.csrf();

  const answer = await b.op('/session/sign-out');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.state.status, 'anonymous');
  assert.notEqual(b.id(), before, 'the context moves to a new id');
  assert.notEqual(answer.body.state.csrf, csrf);
  assert.isFalse(b.store.records.has(createHash('sha256').update(before!).digest('base64url')), 'the old context id holds no record');

  const after = await b.context();
  assert.deepEqual(Object.keys(after.cookies), [], 'every backend cookie is dropped');
  assert.isUndefined(after.bindingId);
  assert.equal((await b.state()).status, 'anonymous');

  // The host ended the session: the same request with the old cookies no longer reads a state.
  const replay = await readState();
  assert.equal(replay.status, 401);
  assert.equal((await replay.json()).error.code, 'Authentication.InvalidSession');
});

test('an oidc login runs through the begin route, navigate, the callback and the completion', async () => {
  const b = browser();
  await b.state();

  const begin = await b.op('/oidc/stub/begin');
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  assert.deepEqual(begin.body.value, { navigate: '/api/oidc/navigate' });
  assert.equal(begin.body.state, null);
  const pending = await b.context();
  assert.equal(pending.pending?.kind, 'oidc');
  assert.ok(Object.keys(pending.cookies).some((name) => name.startsWith('.AspNetCore.Correlation.') || name.startsWith('__Host-tasselli.')), `the flow cookies are held: ${Object.keys(pending.cookies).join(', ')}`);

  const navigate = await b.send(b.bff.navigate, { url: `${publicOrigin}/api/oidc/navigate` });
  assert.equal(navigate.status, 303);
  const authorization = new URL(navigate.headers.get('location')!);
  assert.equal(authorization.origin, 'https://idp.contract.test');
  assert.equal(authorization.searchParams.get('redirect_uri'), `${publicOrigin}/auth/oidc/callback/stub`);
  const again = await b.send(b.bff.navigate, { url: `${publicOrigin}/api/oidc/navigate` });
  assert.equal(new URL(again.headers.get('location')!, publicOrigin).pathname, '/login/oidc', 'the URL is handed out once');

  // The person signs in at the provider, which sends the browser back to the callback with a code.
  const signedIn = await fetch(`${backend}/contract/test/idp/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: authorization.href }),
  });
  assert.equal(signedIn.status, 200);
  const { code } = await signedIn.json();
  const callbackUrl = new URL(`${publicOrigin}/auth/oidc/callback/stub`);
  callbackUrl.searchParams.set('code', code);
  callbackUrl.searchParams.set('state', authorization.searchParams.get('state')!);
  const callback = await b.send(b.bff.oidcCallback('stub'), { url: callbackUrl.href });
  assert.equal(callback.status, 303);
  assert.equal(new URL(callback.headers.get('location')!, publicOrigin).pathname, '/login/oidc');
  const returned = await b.state();
  assert.isNotOk(returned.flowError, `the callback succeeded: ${returned.flowError}`);
  assert.equal(returned.status, 'anonymous');

  const complete = await b.op('/login/oidc/complete');
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.state.status, 'authenticated');
  assert.equal(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  const after = await b.context();
  assert.isUndefined(after.pending);
  assert.deepEqual(b.exchanges, [
    'GET /auth/session/browser/context 200',
    'POST /contract/oidc/begin 302',
    'GET /auth/oidc/callback/stub 302',
    'POST /auth/identity/login/browser/oidc/complete 200',
    'GET /auth/identity/state 200',
  ]);
  assert.ok(b.writes.every((name) => name === contextCookie || name === flowCookie), `the browser got only the context and flow cookies: ${b.writes.join(', ')}`);
});

for (const sameSite of ['lax', 'none'] as const) {
  test(`apple's form_post comes back cross-site and the login completes at the host, context cookie SameSite=${sameSite}`, async () => {
    const b = browser({ contextSameSite: sameSite });
    await b.state();
    const begin = await b.op('/oidc/stub-apple/begin');
    assert.equal(begin.status, 200, JSON.stringify(begin.body));
    assert.equal(b.jar.get(flowCookie)?.sameSite, 'none', 'the flow cookie crosses sites');
    assert.equal(b.contextSameSite(), sameSite, 'createBff passed contextCookie to the context layer');
    const navigate = await b.send(b.bff.navigate, { url: `${publicOrigin}/api/oidc/navigate` });
    const authorization = new URL(navigate.headers.get('location')!);
    assert.equal(authorization.searchParams.get('response_mode'), 'form_post');
    assert.equal(authorization.searchParams.get('redirect_uri'), `${publicOrigin}/auth/oidc/callback/stub-apple`);
    const signedIn = await fetch(`${backend}/contract/test/idp/authorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: authorization.href }) });
    const { code } = await signedIn.json();
    const body = new URLSearchParams({ code, state: authorization.searchParams.get('state')! }).toString();
    const post = (init: { crossSite?: boolean; body?: string } = {}) =>
      b.send(b.bff.oidcCallback('stub-apple'), {
        url: `${publicOrigin}/auth/oidc/callback/stub-apple`,
        method: 'POST',
        // The stub's authorization host stands in for appleid.apple.com: the Kit admits a form_post only from the flow's provider.
        headers: { origin: 'https://idp.contract.test', 'content-type': 'application/x-www-form-urlencoded' },
        body,
        crossSite: true,
        ...init,
      });

    assert.notInclude(b.jar.get(flowCookie)!.value, b.id()!, 'the flow cookie is sealed: no context id in clear');
    // A forged post without the browser's flow cookie, or from another origin, reaches no backend.
    await b.send(b.bff.oidcCallback('stub-apple'), {
      url: `${publicOrigin}/auth/oidc/callback/stub-apple`,
      method: 'POST',
      headers: { origin: 'https://appleid.apple.com', 'content-type': 'application/x-www-form-urlencoded' },
      body,
      crossSite: true,
    });
    const held = b.jar.get(flowCookie)!;
    if (sameSite === 'lax') {
      // Under Lax nothing else names the context cross-site: without its flow cookie the post finds no flow.
      b.jar.delete(flowCookie);
      await post();
      b.jar.set(flowCookie, held);
    }
    assert.notInclude(b.exchanges.join('\n'), '/auth/oidc/callback/stub-apple', 'no backend call');

    const callback = await post();
    assert.equal(callback.status, 303);
    assert.equal(new URL(callback.headers.get('location')!, publicOrigin).pathname, '/login/oidc');
    assert.isFalse(b.jar.has(flowCookie), 'the finished flow dropped its cookie');
    const returned = await b.state();
    assert.isNotOk(returned.flowError, `the callback succeeded: ${returned.flowError}`);
    const complete = await b.op('/login/oidc/complete');
    assert.equal(complete.status, 200, JSON.stringify(complete.body));
    assert.equal(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
    assert.deepEqual(b.exchanges, [
      'GET /auth/session/browser/context 200',
      'POST /contract/oidc/apple/begin 302',
      'POST /auth/oidc/callback/stub-apple 302',
      'POST /auth/identity/login/browser/oidc/complete 200',
      'GET /auth/identity/state 200',
    ]);

    // The spent flow cookie, replayed with the same form: its flow is gone, so the host never sees it again.
    b.jar.set(flowCookie, held);
    await post();
    assert.equal(b.exchanges.filter((line) => line.includes('/auth/oidc/callback/stub-apple')).length, 1, 'a replay reaches no backend');
  });
}

// Begins a flow and has the synthetic provider sign the person in: the callback URL the provider would send back.
async function providerCallback(b: ReturnType<typeof browser>, provider: 'stub' | 'stub-ms', operation = `/oidc/${provider}/begin`, body?: Record<string, unknown>) {
  const begin = body === undefined ? await b.op(operation) : await b.op(operation, body);
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  const navigate = await b.send(b.bff.navigate, { url: `${publicOrigin}/api/oidc/navigate` });
  const authorization = new URL(navigate.headers.get('location')!);
  assert.equal(authorization.searchParams.get('redirect_uri'), `${publicOrigin}/auth/oidc/callback/${provider}`);
  assert.ok(authorization.searchParams.get('code_challenge') && authorization.searchParams.get('nonce') && authorization.searchParams.get('state'), 'PKCE, nonce and state');
  const signedIn = await fetch(`${backend}/contract/test/idp/authorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: authorization.href }) });
  const { code } = await signedIn.json();
  const url = new URL(`${publicOrigin}/auth/oidc/callback/${provider}`);
  url.searchParams.set('code', code);
  url.searchParams.set('state', authorization.searchParams.get('state')!);
  return { url, state: authorization.searchParams.get('state')! };
}

test('two OIDC flows in one browser never mix: the Microsoft-profile flow completes, the superseded Google one finds no flow, and a replay reaches no backend', async () => {
  const b = browser();
  await b.state();
  const google = await providerCallback(b, 'stub');
  const googleCookies = (await b.context()).pending!.cookies as string[];
  assert.ok(googleCookies.length > 0, 'the flow keeps its own bridge cookies');
  const microsoft = await providerCallback(b, 'stub-ms');
  const jar = Object.keys((await b.context()).cookies);
  for (const name of googleCookies) assert.notInclude(jar, name, 'the superseded flow left no cookie');

  await b.send(b.bff.oidcCallback('stub'), { url: google.url.href });
  assert.equal((await b.state()).flowError, 'Bff.FlowExpired');
  assert.notInclude(b.exchanges.join('\n'), '/auth/oidc/callback/stub ', 'the superseded callback reaches no backend');

  const back = await b.send(b.bff.oidcCallback('stub-ms'), { url: microsoft.url.href });
  assert.equal(back.status, 303);
  assert.isNotOk((await b.state()).flowError);
  const complete = await b.op('/login/oidc/complete');
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  assert.deepEqual(Object.keys((await b.context()).cookies).filter((name) => !name.startsWith(prefix)), [], 'no bridge cookie outlives the flow');

  const calls = b.exchanges.filter((line) => line.includes('/auth/oidc/callback/')).length;
  await b.send(b.bff.oidcCallback('stub-ms'), { url: microsoft.url.href });
  assert.equal((await b.state()).flowError, 'Bff.FlowExpired');
  assert.equal(b.exchanges.filter((line) => line.includes('/auth/oidc/callback/')).length, calls, 'a replayed callback reaches no backend');
});

test('a link and a reauthentication finish at the real host during the callback and report their own outcome; a product refusal reports rejected', async () => {
  // Signed in through the provider: no password attempt counts against the logins' limits.
  const b = browser();
  await b.state();
  const login = await providerCallback(b, 'stub');
  await b.send(b.bff.oidcCallback('stub'), { url: login.url.href });
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');
  const records = async () => (await (await fetch(`${backend}/contract/test/oidc-records`)).json()) as { links: number; reauthentications: number };
  const before = await records();
  const read = async () => (await b.send(b.bff.getState, { url: `${publicOrigin}/api/state` })).json();

  for (const [operation, purpose, counter] of [['/oidc/stub/link', 'link', 'links'], ['/oidc/stub/reauth', 'reauthenticate', 'reauthentications']] as const) {
    const flow = await providerCallback(b, 'stub', operation);
    const back = await b.send(b.bff.oidcCallback('stub'), { url: flow.url.href });
    assert.equal(back.headers.get('location'), '/settings/security', 'the flow returns to its own page');
    const state = await read();
    assert.deepEqual(state.oidc, { provider: 'stub', purpose, outcome: 'completed' }, purpose);
    assert.equal(state.status, 'authenticated', 'the session is untouched');
    assert.notProperty(state, 'flowError');
    assert.equal((await records())[counter], before[counter] + 1, `the product recorded the ${purpose}`);

    assert.equal((await fetch(`${backend}/contract/test/refuse-next-oidc`, { method: 'POST' })).status, 204);
    const refused = await providerCallback(b, 'stub', operation);
    await b.send(b.bff.oidcCallback('stub'), { url: refused.url.href });
    const failed = await read();
    assert.equal(failed.oidc?.outcome, 'rejected', purpose);
    assert.equal(failed.oidc?.purpose, purpose);
    assert.ok(failed.oidc?.code);
    assert.notProperty(failed, 'flowError', 'a failed link or reauthentication never reaches the login page');
    assert.equal((await records())[counter], before[counter] + 1, 'nothing recorded for the refused one');
  }
});

test('a forged state is refused by the real host without ending the flow; a denied consent spends the state, and cancel clears the flow', async () => {
  const b = browser();
  await b.state();
  const genuine = await providerCallback(b, 'stub-ms');
  const forged = new URL(genuine.url);
  forged.searchParams.set('state', 'forged-state');
  await b.send(b.bff.oidcCallback('stub-ms'), { url: forged.href });
  assert.equal((await b.state()).flowError, 'Authentication.ExternalRejected');
  assert.equal((await b.context()).pending?.kind, 'oidc', 'a request anyone can send does not end the flow');
  await b.send(b.bff.oidcCallback('stub-ms'), { url: genuine.url.href });
  assert.isNotOk((await b.state()).flowError, 'the genuine callback still completes');
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');

  const other = browser();
  await other.state();
  const refused = await providerCallback(other, 'stub');
  const denied = new URL(`${publicOrigin}/auth/oidc/callback/stub`);
  denied.searchParams.set('error', 'access_denied');
  denied.searchParams.set('state', refused.state);
  await other.send(other.bff.oidcCallback('stub'), { url: denied.href });
  assert.equal((await other.state()).flowError, 'Authentication.ExternalRejected');
  // The provider's refusal spent the state at the host: the code that follows is refused as well.
  await other.send(other.bff.oidcCallback('stub'), { url: refused.url.href });
  assert.equal((await other.state()).flowError, 'Authentication.ExternalRejected');
  const flow = (await other.state()).flow;
  const cancel = (body: object) => other.send(other.bff.cancel, { method: 'POST', url: `${publicOrigin}/api/cancel`, headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'x-app-csrf': other.csrf()!, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.match(flow, /^[A-Za-z0-9_-]{43}$/);
  const unnamed = await cancel({});
  assert.deepEqual([unnamed.status, (await unnamed.json()).code], [409, 'Bff.FlowRequired']);
  assert.equal((await other.context()).pending?.kind, 'oidc');
  const cancelled = await cancel({ flow });
  assert.equal(cancelled.status, 200);
  const context = await other.context();
  assert.isUndefined(context.pending);
  assert.deepEqual(Object.keys(context.cookies).filter((name) => !name.startsWith(prefix)), [], 'cancel takes the flow cookies');
});

test('the real host replays a lost refresh under the same request id, and a sign-in as another person tells the product who was there', async () => {
  const seen: Array<[string, IdentityEventInfo]> = [];
  const b = browser({
    product: defineProductContext<{ notes: string[] }>({
      initial: () => ({ notes: [] }),
      validate: (value) => (value && typeof value === 'object' && Array.isArray((value as { notes: unknown }).notes) ? (value as { notes: string[] }) : undefined),
      on: {
        signIn: (state, info) => (seen.push(['signIn', info]), info.userId !== undefined && info.userId === info.previousUserId ? state : { notes: [] }),
        noSession: (state) => state,
      },
    }),
  });
  await b.signIn();
  const first = (await b.state()).identity.userId;

  // A refresh whose answer is lost: the jar still holds the spent refresh token, and the checkpointed id goes again.
  const fixed = randomBytes(32).toString('base64url');
  const { before, renewed } = await b.within(async (event, context) => {
    const before = structuredClone(context.cookies);
    context.refreshRetry = fixed;
    await b.bff.session.refresh(event, context);
    return { before, renewed: context.cookies[`${prefix}access`]!.value };
  });
  const replayed = await b.within(async (event, context) => {
    context.cookies = structuredClone(before);
    context.refreshRetry = fixed;
    await b.bff.session.refresh(event, context);
    return context.cookies[`${prefix}access`]!.value;
  });
  assert.equal(replayed, renewed, 'the same grant');
  assert.deepEqual(b.exchanges.slice(-2), ['POST /auth/session/browser/refresh 200', 'POST /auth/session/browser/refresh 200']);
  // Another id for the spent token is a conflict, not a second grant.
  const conflict = await failure(
    b.within(async (event, context) => {
      const kept = structuredClone(context.cookies);
      context.cookies = structuredClone(before);
      try {
        await b.bff.session.refresh(event, context);
      } finally {
        context.cookies = kept;
      }
    }),
  );
  assert.equal(conflict.code, 'Authentication.RefreshConflict');
  assert.equal((await b.state()).status, 'authenticated', 'the replayed grant is the live session');

  await b.within(async (_event, context) => void ((context.product as unknown as { notes: string[] }).notes = ['a note of the first person']));
  const other = await b.op('/login/password', { login: 'reset@contract.test', password });
  assert.equal(other.status, 200, JSON.stringify(other.body));
  assert.equal(other.body.state.identity.userId, '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b');
  assert.deepEqual(seen.at(-1), ['signIn', { userId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', previousUserId: first }]);
  const context = await b.context();
  assert.deepEqual(context.product, { notes: [] }, 'the first person\'s notes do not reach the second');
  assert.equal(context.subject, '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b');
});

test('a dropped answer of a product write: the certified idempotent route runs once on retry, the other answers OutcomeUnknown', async () => {
  // The second person signs in: the main login's attempt limit stays for the tests that follow.
  const b = browser();
  assert.equal((await b.op('/login/password', { login: 'reset@contract.test', password })).status, 200);
  const executions = async () => (await (await fetch(`${backend}/contract/test/notes`)).json()).executions as number;
  const dropNext = async () => assert.equal((await fetch(`${backend}/contract/test/drop-next-note`, { method: 'POST' })).status, 204);
  const before = await executions();

  await dropNext();
  const lost = await b.op('/notes/add', { text: 'hello' }, { requestId: 'contract-note-idempotent-01' });
  assert.equal(lost.status, 503, JSON.stringify(lost.body));
  assert.equal(await executions(), before + 1, 'the write happened, its answer was lost');
  const retried = await b.op('/notes/add', { text: 'hello' }, { requestId: 'contract-note-idempotent-01' });
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  assert.deepEqual(retried.body.value, { id: `note-${before + 1}` }, 'the first outcome');
  assert.equal(await executions(), before + 1, 'not run twice');

  await dropNext();
  assert.equal((await b.op('/notes/plain', { text: 'hello' }, { requestId: 'contract-note-plain-0001' })).status, 503);
  const unknown = await b.op('/notes/plain', { text: 'hello' }, { requestId: 'contract-note-plain-0001' });
  assert.deepEqual([unknown.status, unknown.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.equal(await executions(), before + 2);
});

test('a TOTP enrollment secret reaches the browser once and never the stored context, against the real host', async () => {
  const b = browser();
  assert.equal((await b.op('/login/password', { login: 'reset@contract.test', password })).status, 200);
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const secret = begun.body.value.sharedSecret as string;
  assert.ok(secret && secret.length >= 16);
  assert.notInclude(JSON.stringify(await b.context()), secret);
  const again = await b.op('/factors/totp/enrollment', { name: 'Phone' }, { requestId: b.lastRequestId() });
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered']);
});

test('a factor write that keeps the invalid-proof refusal answers the host\'s 400 for a spent proof and drops it; the default entry answers 409, against the real host', async () => {
  // The third person: one more sign-in leaves the reset person its attempt limit.
  const b = browser();
  assert.equal((await b.op('/login/password', { login: 'tabs@contract.test', password })).status, 200);
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const token = (await b.context()).stepUp!.token;
  const begun = await b.op('/factors/totp/enrollment/strict', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  // The spent proof held again: the host refuses it as a used proof.
  const holdSpent = () => b.within(async (event, context) => b.bff.elevation.holdProof(context, { proof: token }, event));
  await holdSpent();
  const refused = await b.op('/factors/totp/enrollment/strict', { name: 'Phone' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [400, 'Authentication.InvalidProof', 'backend'], b.exchanges.join('\n'));
  assert.isUndefined((await b.context()).stepUp, 'the refused proof is dropped');
  await holdSpent();
  const plain = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.deepEqual([plain.status, plain.body.code], [409, 'Bff.StepUpRequired'], b.exchanges.join('\n'));
  assert.isUndefined((await b.context()).stepUp);
});

test('a cancel naming the session that began the work leaves the work of a later session in the same browser, against the real host', async () => {
  // The host's third person, so the other two keep their attempt limits for the tests that follow.
  const b = browser();
  const bindings: string[] = [];
  const signIn = async () => {
    const answer = await b.op('/login/password', { login: 'tabs@contract.test', password });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.match(answer.body.state.binding, /^[A-Za-z0-9_-]{43}$/);
    bindings.push(answer.body.state.binding);
    return answer.body.state.identity.session.id as string;
  };
  const earlier = await signIn();
  // Another tab signs in again: a new session in the same BFF context, which then holds a step-up proof and an
  // enrollment challenge for it.
  const later = await signIn();
  assert.notEqual(bindings[1], bindings[0], 'a sign-in renews the binding the state names');
  assert.notEqual(later, earlier, 'a sign-in starts a new session');
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  assert.equal((await b.op('/factors/totp/enrollment', { name: 'Phone' })).status, 200);
  const work = async () => {
    const context = await b.context();
    return { proof: context.stepUp !== undefined, enrollment: context.enrollment?.kind };
  };
  const cancel = (session: string, binding?: string) =>
    b.send(b.bff.cancel, { method: 'POST', url: `${publicOrigin}/api/cancel`, headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': b.csrf()! }, body: JSON.stringify(binding ? { session, binding } : { session }) });
  const held = await work();
  assert.equal(held.proof, true);
  assert.isString(held.enrollment);

  const stale = await cancel(earlier, bindings[0]);
  assert.equal(stale.status, 200);
  assert.equal((await stale.json()).state.identity.session.id, later);
  assert.deepEqual(await work(), held, 'the earlier session\'s cancel ends nothing of the later one');
  const bare = await cancel(later);
  assert.deepEqual([bare.status, (await bare.json()).code], [400, 'Bff.InvalidInput']);
  assert.deepEqual(await work(), held, 'the current session named without its binding is refused and ends nothing');
  assert.equal((await cancel(later, bindings[0])).status, 200);
  assert.deepEqual(await work(), held, 'the later session named with a binding it no longer has ends nothing');

  assert.equal((await cancel(later, (await b.state()).binding)).status, 200);
  assert.deepEqual(await work(), { proof: false, enrollment: undefined }, 'the later session\'s own cancel drops it');
});

// RFC 6238 with Tasselli's parameters (SHA-1, 6 digits, 30 seconds) for a base32 secret, at the host's time.
function totp(secret: string, at: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function hostNow(advanceSeconds = 0): Promise<number> {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds }) });
  assert.equal(response.status, 200);
  return Date.parse(((await response.json()) as { now: string }).now);
}

test('a second factor whose answer was lost signs in on an edited code under the held step id, and an unoffered method reaches no host route, against the real host', async () => {
  const b = browser();
  const factorLogin = 'factor@contract.test';
  assert.equal((await b.op('/login/password', { login: factorLogin, password })).body.state.status, 'authenticated');
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const secret = begun.body.value.sharedSecret as string;
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(secret, await hostNow()) });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  assert.equal((await b.op('/session/sign-out')).status, 200);

  const abandoned = await b.op('/login/password', { login: factorLogin, password });
  assert.equal(abandoned.body.state.status, 'second-factor-required');
  const cancel = (flow: unknown) => b.send(b.bff.cancel, { method: 'POST', url: `${publicOrigin}/api/cancel`, headers: {
    origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': b.csrf()!,
  }, body: JSON.stringify({ flow }) });
  const beforeCancel = b.exchanges.length;
  assert.equal((await (await cancel(abandoned.body.state.flow)).json()).state.status, 'anonymous');
  assert.equal(b.exchanges.length, beforeCancel);
  assert.isUndefined((await b.context()).pending);

  const first = await b.op('/login/password', { login: factorLogin, password });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.state.methods, ['totp']);
  // The pending login offers only TOTP: a recovery code or a passkey is refused by the BFF and no host route runs.
  const sentBefore = b.exchanges.length;
  assert.deepEqual(await (await cancel(abandoned.body.state.flow)).json(), { state: null });
  assert.equal((await b.context()).pending?.kind, 'second-factor');
  for (const [path, body] of [['/login/second-factor/recovery', { code: 'aaaa-bbbb' }], ['/login/second-factor/passkey', {}]] as const) {
    const refused = await b.op(path, body);
    assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.MethodNotOffered'], path);
  }
  assert.equal(b.exchanges.length, sentBefore, 'nothing reached the host');

  // A later time step than the enrollment's, which Tasselli has spent.
  const code = totp(secret, await hostNow(31));
  b.dropAnswerOf('/auth/identity/login/browser/second-factor/totp');
  const lost = await b.op('/login/second-factor/totp', { code });
  assert.isAtLeast(lost.status, 500, JSON.stringify(lost.body));
  assert.equal((await b.state()).status, 'second-factor-required', 'the BFF never saw the grant');
  // The person edits the code (a new browser request with another body). The held step id goes out with it, so the
  // host replays the grant of the first send, whose continuation it already spent, instead of refusing it.
  const edited = code === '000000' ? '000001' : '000000';
  const replayed = await b.op('/login/second-factor/totp', { code: edited });
  assert.equal(replayed.status, 200, JSON.stringify(replayed.body));
  assert.equal(replayed.body.state.status, 'authenticated');
  assert.equal(replayed.body.state.identity.userId, '3e8f1a2b-6c7d-4e9f-8a0b-1c2d3e4f5a6b');
});

// A synthetic WebAuthn authenticator: ES256 keys, a "none" attestation and assertions over the relying party of the
// public origin. Whether a credential is discoverable is the authenticator's choice; a non-resident one answers no
// user handle, so only options that name it (allowCredentials) let the backend find its owner.
function cbor(value: unknown): Buffer {
  const head = (major: number, length: number) =>
    length < 24 ? Buffer.from([(major << 5) | length]) : length < 256 ? Buffer.from([(major << 5) | 24, length]) : Buffer.from([(major << 5) | 25, length >> 8, length & 255]);
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  const entries = [...(value as Map<unknown, unknown>).entries()];
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

const rpHash = createHash('sha256').update(new URL(publicOrigin).hostname).digest();
const b64 = (bytes: Buffer) => bytes.toString('base64url');

interface SyntheticPasskey {
  id: Buffer;
  key: KeyObject;
  userHandle?: string;
  counter: number;
}

function createCredential(options: { challenge: string; user: { id: string } }, resident: boolean) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  const cose = cbor(new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
  const length = Buffer.from([id.length >> 8, id.length & 255]);
  const authData = Buffer.concat([rpHash, Buffer.from([0x45]), Buffer.alloc(4), Buffer.alloc(16), length, id, cose]);
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin: publicOrigin, crossOrigin: false }));
  const attestation = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
  const passkey: SyntheticPasskey = { id, key: privateKey, counter: 0, ...(resident ? { userHandle: options.user.id } : {}) };
  const credential = { id: b64(id), rawId: b64(id), type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {}, response: { clientDataJSON: b64(clientData), attestationObject: b64(attestation), transports: ['internal'] } };
  return { passkey, credential };
}

function assertion(passkey: SyntheticPasskey, options: { challenge: string }) {
  passkey.counter += 1;
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(passkey.counter);
  const authData = Buffer.concat([rpHash, Buffer.from([0x05]), counter]);
  const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: publicOrigin, crossOrigin: false }));
  const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), passkey.key);
  return {
    id: b64(passkey.id),
    rawId: b64(passkey.id),
    type: 'public-key',
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
    response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature), ...(passkey.userHandle ? { userHandle: passkey.userHandle } : {}) },
  };
}

// Tasselli 0.32 raises a Primary session to MultiFactor when a factor enrollment carries a fresh password proof; older
// hosts, and every host without the proof, complete the enrollment and keep the session as it was.
const raisesOnEnrollment = () => major > 0 || minor >= 32;

test('an authenticator enrollment begun under a held password proof sends it once in the step-up header and, from Tasselli 0.32, raises the session the BFF keeps using, against the real host', async () => {
  const b = browser();
  const signedIn = await b.op('/login/password', { login: 'raise@contract.test', password });
  assert.equal(signedIn.body.state.identity.session.assurance, 'primary');
  const sessionId = signedIn.body.state.identity.session.id as string;
  const binding = signedIn.body.state.binding as string;
  assert.isString(binding);
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const from = b.exchanges.length;
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  assert.deepEqual(b.exchanges.slice(from).filter((line) => !line.startsWith('GET ')), ['POST /auth/identity/factors/totp/enrollment 200 (proof)'], 'the held proof goes once, with the begin');
  assert.isTrue((await b.context()).stepUp?.used, 'the proof is spent');
  const completing = b.exchanges.length;
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(begun.body.value.sharedSecret as string, await hostNow()) });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  assert.notInclude(b.exchanges.slice(completing).join('\n'), '(proof)', 'the completion sends none');
  assert.deepEqual(Object.keys(enrolled.body.value), ['signInAgainForMfa'], 'the new grant never reaches the browser');
  assert.isFalse(enrolled.body.value.signInAgainForMfa);
  const identity = (await b.state()).identity;
  assert.equal(identity.session.id, sessionId, 'the same session');
  assert.equal((await b.state()).binding, binding, 'the resealed client cookie is the same binding');
  assert.equal(identity.session.assurance, raisesOnEnrollment() ? 'multiFactor' : 'primary');
  // The raise replaced the access and refresh cookies: past the access lifetime, the BFF renews with the new refresh
  // cookie and the session stays signed in.
  await advanceHostClock(90);
  const later = await b.state();
  assert.equal(later.status, 'authenticated', b.exchanges.join('\n'));
  assert.equal(later.identity.session.assurance, raisesOnEnrollment() ? 'multiFactor' : 'primary');
  assert.equal((await b.op('/session/sign-out')).status, 200);
});

test('an authenticator enrollment with no proof held completes with no step-up asked and keeps a Primary session, against the real host', async () => {
  const b = browser();
  assert.equal((await b.op('/login/password', { login: 'keep@contract.test', password })).status, 200);
  const from = b.exchanges.length;
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, `${JSON.stringify(begun.body)}\n${b.exchanges.join('\n')}`);
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(begun.body.value.sharedSecret as string, await hostNow()) });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  assert.deepEqual(Object.keys(enrolled.body.value), ['signInAgainForMfa']);
  assert.notInclude(b.exchanges.slice(from).join('\n'), '(proof)', 'no step-up proof was sent');
  assert.notInclude(b.exchanges.slice(from).join('\n'), 'StepUpRequired', 'no step-up was asked');
  assert.equal((await b.state()).identity.session.assurance, 'primary');
  assert.equal((await b.op('/session/sign-out')).status, 200);
});

test('a non-resident passkey signs in only from the allow-list a product begin gets from Tasselli for the named person; a resident one also discoverably, against the real host', async () => {
  const b = browser();
  const passkeyLogin = 'passkey@contract.test';
  assert.equal((await b.op('/login/password', { login: passkeyLogin, password })).body.state.status, 'authenticated');
  const enrolled: SyntheticPasskey[] = [];
  for (const resident of [true, false]) {
    // With a passkey enrolled, Tasselli wants the step-up from it rather than the password.
    if (enrolled.length === 0) assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
    else {
      const stepUp = await b.op('/step-up/passkey');
      assert.equal(stepUp.status, 200, JSON.stringify(stepUp.body));
      const proof = await b.op('/step-up/passkey/complete', { credential: assertion(enrolled[0]!, stepUp.body.value.publicKey) });
      assert.equal(proof.status, 200, JSON.stringify(proof.body));
    }
    const begun = await b.op('/factors/passkeys/enrollment');
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    const { passkey, credential } = createCredential(begun.body.value.publicKey, resident);
    const done = await b.op('/factors/passkeys/enrollment/complete', { credential, name: resident ? 'Resident' : 'Non-resident' });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    enrolled.push(passkey);
    // The first passkey was added under the password proof: Tasselli 0.32 raised the session.
    if (enrolled.length === 1) assert.equal((await b.state()).identity.session.assurance, raisesOnEnrollment() ? 'multiFactor' : 'primary');
  }
  const [resident, nonResident] = enrolled as [SyntheticPasskey, SyntheticPasskey];
  assert.equal((await b.op('/session/sign-out')).status, 200);

  // Tasselli's own begin: discoverable options, no allow-list. The non-resident credential answers no user handle and
  // finds no owner; the resident one signs in.
  const discoverable = await b.op('/login/passkey');
  assert.equal(discoverable.status, 200, JSON.stringify(discoverable.body));
  assert.deepEqual(discoverable.body.value.publicKey.allowCredentials ?? [], [], 'no allow-list');
  const refused = await b.op('/login/passkey/complete', { credential: assertion(nonResident, discoverable.body.value.publicKey) });
  assert.isAtLeast(refused.status, 400);
  assert.isBelow(refused.status, 500, JSON.stringify(refused.body));
  assert.equal((await b.state()).status, 'anonymous');
  const again = await b.op('/login/passkey');
  const residentIn = await b.op('/login/passkey/complete', { credential: assertion(resident, again.body.value.publicKey) });
  assert.equal(residentIn.status, 200, JSON.stringify(residentIn.body));
  assert.equal(residentIn.body.state.identity.userId, '7c2d9e4f-1a3b-4c5d-8e6f-0a1b2c3d4e5f');
  assert.equal((await b.op('/session/sign-out')).status, 200);

  // The person names themselves: the product begin answers Tasselli's options for that subject, which list both
  // credentials, and the non-resident one signs in through Tasselli's completion.
  const named = await b.op('/login/passkey/identifier', { login: passkeyLogin });
  assert.equal(named.status, 200, JSON.stringify(named.body));
  assert.sameMembers((named.body.value.publicKey.allowCredentials as Array<{ id: string }>).map((item) => item.id), enrolled.map((item) => b64(item.id)));
  assert.notInclude(JSON.stringify(named.body), 'challengeId');
  const signedIn = await b.op('/login/passkey/identifier/complete', { credential: assertion(nonResident, named.body.value.publicKey) });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.equal(signedIn.body.state.identity.userId, '7c2d9e4f-1a3b-4c5d-8e6f-0a1b2c3d4e5f');
  assert.equal((await b.op('/session/sign-out')).status, 200);

  // An unknown login: the product's refusal passes as it is, and no challenge is held.
  const unknown = await b.op('/login/passkey/identifier', { login: 'nobody@contract.test' });
  assert.deepEqual([unknown.status, unknown.body.code], [400, 'Authentication.InvalidCredentials']);
  assert.isUndefined((await b.context()).enrollment);
});

test('the /testing session fixtures have the shape of the host\'s answers', async () => {
  const b = browser();
  await b.state();
  await b.op('/login/password', { login, password: `${password}-wrong` });
  await b.signIn();
  const answer = (method: string, path: string, status: number) => {
    const found = b.answers.find((item) => item.method === method && item.path === path && item.status === status);
    if (!found) assert.fail(`no ${method} ${path} ${status} answer`);
    return found;
  };

  const context = answer('GET', '/auth/session/browser/context', 200);
  assertSameShape(JSON.parse(context.text), tasselliSessionContext());

  const refused = answer('POST', '/auth/identity/login/browser/password', 400);
  assertSameShape(JSON.parse(refused.text), tasselliErrorBody('Authentication.InvalidCredentials'));

  const signedIn = answer('POST', '/auth/identity/login/browser/password', 200);
  assertSameShape(JSON.parse(signedIn.text), { isSuccess: true, value: tasselliLoginSignedIn(), error: null });
  const grant = signedIn.headers.getSetCookie();
  const fixture = tasselliGrantCookies();
  assert.deepEqual(grant.map((line) => line.split('=')[0]), fixture.map((line) => line.split('=')[0]));
  grant.forEach((line, index) => assert.deepEqual(attributes(fixture[index]!), attributes(line), `the attributes of ${line.split('=')[0]}`));

  const state = answer('GET', '/auth/identity/state', 200);
  const stateAnswer = JSON.parse(state.text) as { value: Record<string, unknown> };
  // The members a 0.34 host adds (the host capabilities and the access policy) are checked on their own below.
  if (hasAccess) {
    assert.deepEqual(stateAnswer.value.features, { actionConfirmation: true });
    // The remembered factor adds its two members, which the remembered factor cases check.
    const { rememberedFactor: _remembered, relaxations: _relaxations, ...access } = stateAnswer.value.access as Record<string, unknown>;
    assertSameShape(access, { zone: { id: 'contract-network', displayName: 'Contract network' }, reason: null });
    delete stateAnswer.value.features;
    delete stateAnswer.value.access;
  }
  // A 0.35 host adds the count of device keys (RFC 0006), which the Kit does not read.
  if (major > 0 || minor >= 35) {
    const factors = stateAnswer.value.factors as Record<string, unknown>;
    assert.isNumber(factors.deviceKeys);
    delete factors.deviceKeys;
  }
  // A host before 0.40 does not say when the session ends: the fixture leaves that out as its documentation says.
  const older = major === 0 && minor < 40 ? { serverTime: undefined, session: { endsAt: undefined } } : {};
  const value = JSON.parse(JSON.stringify(tasselliAuthenticationState(older)));
  assertSameShape(stateAnswer, { isSuccess: true, value, error: null });

  // A flat session error: /elevate with a lapsed access token.
  await advanceHostClock(90);
  await failure(b.within((event, context) => b.bff.elevation.elevate(event, context, 'not-a-proof')));
  const lapsed = answer('POST', '/auth/session/browser/elevate', 401);
  const flat = tasselliSessionErrorResponse('Authentication.InvalidSession');
  assert.equal(flat.status, lapsed.status);
  assertSameShape(JSON.parse(lapsed.text), await flat.json());
});

// A product sign-up on the host: it issues a confirmation link and "mails" it to the synthetic outbox, from which the
// token is read as a person's mail client would open it. No real mail is sent.
async function signUp(lifetimeSeconds = 600) {
  const email = `person-${randomBytes(6).toString('hex')}@contract.test`;
  const created = await fetch(`${backend}/contract/test/sign-ups`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, lifetimeSeconds }),
  });
  assert.equal(created.status, 200);
  const { userId } = (await created.json()) as { userId: string };
  const mail = await fetch(`${backend}/contract/test/outbox?to=${encodeURIComponent(email)}`);
  assert.equal(mail.status, 200);
  const { text } = (await mail.json()) as { text: string };
  const link = new URL(/https:\/\/\S+/.exec(text)![0]);
  assert.equal(link.origin + link.pathname, `${publicOrigin}/confirm-email`);
  assert.equal(link.search, '', 'the token is never in the query, which reaches server logs');
  const token = new URLSearchParams(link.hash.slice(1)).get('token')!;
  assert.match(token, /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  return { userId, token, email };
}

async function signUpRecord(userId: string): Promise<{ confirmations: number; passwords: number }> {
  const response = await fetch(`${backend}/contract/test/sign-ups/${userId}`);
  return (await response.json()) as { confirmations: number; passwords: number };
}

const confirmations = async (userId: string) => (await signUpRecord(userId)).confirmations;

// The token of the last synthetic mail to an address, and the page its link opens.
async function mailedLink(to: string): Promise<{ page: string; token: string }> {
  const mail = await fetch(`${backend}/contract/test/outbox?to=${encodeURIComponent(to)}`);
  assert.equal(mail.status, 200);
  const { text } = (await mail.json()) as { text: string };
  const link = new URL(/https:\/\/\S+/.exec(text)![0]);
  assert.equal(link.search, '');
  return { page: link.pathname, token: new URLSearchParams(link.hash.slice(1)).get('token')! };
}

async function control(path: string) {
  const response = await fetch(`${backend}${path}`, { method: 'POST' });
  assert.equal(response.status, 204);
}

const withoutTrace = ({ traceId: _traceId, ...body }: Record<string, unknown>) => body;

// Changes one character of a token and keeps it canonical, so the backend decodes it and looks it up: the last
// character of each part cycles through the values whose unused bits are clear.
function tamper(token: string, part: 'selector' | 'secret'): string {
  const [selector, secret] = token.split('.') as [string, string];
  const next = (value: string, set: string) => value.slice(0, -1) + set[(set.indexOf(value.at(-1)!) + 1) % set.length];
  return part === 'selector' ? `${next(selector, 'AQgw')}.${secret}` : `${selector}.${next(secret, 'AEIMQUYcgkosw048')}`;
}

// The same token with the selector's unused bits set: Tasselli 0.29 answers it with a 500, so the Kit refuses it first.
const nonCanonical = (token: string) => `${token.slice(0, 21)}${String.fromCharCode(token.charCodeAt(21) + 1)}${token.slice(22)}`;
const refused = { code: 'Authentication.InvalidProof', source: 'backend', status: 400 };

test('an emailed confirmation link: a scanner GET consumes nothing, the button confirms once and a replay is refused', async () => {
  const { userId, token } = await signUp();

  // A mail scanner fetches the link. The page is the product's and the token is in the fragment, which no request
  // carries; a GET of the operation itself, token in the query, is refused before the backend is called.
  const scanner = browser();
  const scanned = await scanner.send(scanner.bff.operation(emailConfirmationOperation), { url: `${publicOrigin}/api${emailConfirmationOperation}?token=${token}` });
  assert.equal(scanned.status, 405);
  assert.notInclude(scanner.exchanges.join('\n'), '/contract/sign-ups/confirm');
  assert.equal(await confirmations(userId), 0);

  // The person presses the button: one POST with the CSRF token and a request id.
  const person = browser();
  const confirmed = await person.op(emailConfirmationOperation, { token });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(confirmed.body.state.status, 'anonymous');
  assert.notProperty(confirmed.body, 'value');
  assert.include(person.exchanges, 'POST /contract/sign-ups/confirm 200');
  assert.equal(await confirmations(userId), 1);
  assert.notInclude(JSON.stringify(await person.context()), token, 'the context keeps no token');

  // The same link again, from the same browser with a new request or from another one, is refused and confirms nothing.
  const again = await person.op(emailConfirmationOperation, { token });
  const elsewhere = await browser().op(emailConfirmationOperation, { token });
  for (const answer of [again, elsewhere]) {
    assert.equal(answer.status, 400);
    assert.deepEqual(withoutTrace(answer.body), refused);
  }
  assert.equal(await confirmations(userId), 1);
});

test('an expired and a tampered confirmation link are refused exactly as a used one, and the tampered try spends nothing', async () => {
  const expiring = await signUp(60);
  const kept = await signUp();
  await advanceHostClock(120);

  const expired = await browser().op(emailConfirmationOperation, { token: expiring.token });
  const tamperedSecret = await browser().op(emailConfirmationOperation, { token: tamper(kept.token, 'secret') });
  const tamperedSelector = await browser().op(emailConfirmationOperation, { token: tamper(kept.token, 'selector') });
  const malformed = await browser().op(emailConfirmationOperation, { token: 'not-a-link-token' });
  const unchecked = browser();
  const notCanonical = await unchecked.op(emailConfirmationOperation, { token: nonCanonical(kept.token) });
  assert.notInclude(unchecked.exchanges.join('\n'), '/contract/sign-ups/confirm', 'refused before the backend');
  for (const [label, answer] of Object.entries({ expired, tamperedSecret, tamperedSelector, malformed, notCanonical })) {
    assert.equal(answer.status, 400, label);
    assert.deepEqual(withoutTrace(answer.body), refused, label);
  }
  assert.equal(await confirmations(expiring.userId), 0);
  assert.equal(await confirmations(kept.userId), 0);

  // The real link of the tampered one still works, once.
  const real = await browser().op(emailConfirmationOperation, { token: kept.token });
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.equal(await confirmations(kept.userId), 1);
});


test('a confirmation voids the links mailed before it, and a lost answer is replayed without a second confirmation', async () => {
  const { userId, token: first, email } = await signUp();
  await control(`/contract/test/sign-ups/${userId}/resend`);
  const { token: resent } = await mailedLink(email);
  assert.notEqual(resent, first);

  const person = browser();
  const requestId = `contract-lost-${randomBytes(12).toString('hex')}`;
  const confirmed = await person.op(emailConfirmationOperation, { token: first }, { requestId });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  // The answer was lost on the way to the browser: the client retries with the request id it kept.
  const replay = await person.op(emailConfirmationOperation, { token: first }, { requestId });
  assert.equal(replay.status, 200);
  assert.equal(person.exchanges.filter((line) => line.startsWith('POST /contract/sign-ups/confirm')).length, 1, 'the replay sent nothing');
  assert.equal(await confirmations(userId), 1);

  // The resent link was revoked by the confirmation.
  const stale = await browser().op(emailConfirmationOperation, { token: resent });
  assert.deepEqual([stale.status, withoutTrace(stale.body)], [400, refused]);
  assert.equal(await confirmations(userId), 1);
});

test('a registration finished with a password on a 204 wire: a policy refusal keeps the link, the completion runs once', async () => {
  const { userId, token } = await signUp();
  const person = browser();
  const weak = await person.op('/registration/complete', { token, password: 'short' });
  assert.deepEqual([weak.status, weak.body.code], [422, 'Authentication.PasswordPolicy'], 'the policy refusal keeps its code');
  const done = await person.op('/registration/complete', { token, password: 'a good long password' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.include(person.exchanges, 'POST /contract/sign-ups/complete 204');
  assert.notProperty(done.body, 'value');
  assert.deepEqual(await signUpRecord(userId), { confirmations: 1, passwords: 1 });
  const again = await browser().op('/registration/complete', { token, password: 'a good long password' });
  assert.deepEqual([again.status, withoutTrace(again.body)], [400, refused]);
  assert.deepEqual(await signUpRecord(userId), { confirmations: 1, passwords: 1 });
});

// Tasselli's own password reset routes (0.29.0), for the second seeded person.
const resetLogin = 'reset@contract.test';
let resetPassword = password;

async function requestReset() {
  const answer = await browser().op('/password-reset/request', { login: resetLogin });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const link = await mailedLink(resetLogin);
  assert.equal(link.page, '/reset-password');
  assert.match(link.token, tasselliLinkToken);
  return link.token;
}

async function signsIn(secret: string): Promise<boolean> {
  const answer = await browser().op('/login/password', { login: resetLogin, password: secret });
  if (answer.status === 200) return true;
  assert.deepEqual([answer.status, answer.body.code], [400, 'Authentication.InvalidCredentials']);
  return false;
}

test('a reset link: a scanner GET spends nothing, a policy refusal keeps the link, the reset runs once and a lost answer is replayed', async () => {
  const token = await requestReset();
  const scanner = browser();
  const scanned = await scanner.send(scanner.bff.operation('/password-reset/complete'), { url: `${publicOrigin}/api/password-reset/complete?token=${token}` });
  assert.equal(scanned.status, 405);
  assert.notInclude(scanner.exchanges.join('\n'), 'password-reset/browser/complete');

  const person = browser();
  const weak = await person.op('/password-reset/complete', { token, newPassword: 'short' });
  assert.deepEqual([weak.status, weak.body.code], [422, 'Authentication.PasswordPolicy']);
  const chosen = `new-${randomBytes(12).toString('base64url')}`;
  const requestId = `contract-reset-${randomBytes(12).toString('hex')}`;
  const done = await person.op('/password-reset/complete', { token, newPassword: chosen }, { requestId });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const replay = await person.op('/password-reset/complete', { token, newPassword: chosen }, { requestId });
  assert.equal(replay.status, 200, 'a lost answer retried with its request id is replayed');
  assert.equal(person.exchanges.filter((line) => line.startsWith('POST /auth/identity/password-reset/browser/complete 200')).length, 1);
  assert.isTrue(await signsIn(chosen));
  assert.isFalse(await signsIn(resetPassword));
  resetPassword = chosen;

  const again = await browser().op('/password-reset/complete', { token, newPassword: `other-${randomBytes(12).toString('base64url')}` });
  assert.deepEqual([again.status, again.body.code], [400, 'Authentication.InvalidProof']);
  assert.isTrue(await signsIn(resetPassword));
});

test('a reset refused by the product write answers 409 PasswordWriteRefused, keeps the old password and spends the link', async () => {
  const token = await requestReset();
  await control('/contract/test/refuse-next-password-write');
  const chosen = `new-${randomBytes(12).toString('base64url')}`;
  const refusedWrite = await browser().op('/password-reset/complete', { token, newPassword: chosen });
  assert.deepEqual([refusedWrite.status, refusedWrite.body.code], [409, 'Authentication.PasswordWriteRefused']);
  assert.isTrue(await signsIn(resetPassword), 'the old password still signs in');
  assert.isFalse(await signsIn(chosen));
  const again = await browser().op('/password-reset/complete', { token, newPassword: chosen });
  assert.deepEqual([again.status, again.body.code], [400, 'Authentication.InvalidProof'], 'the link is spent');
});

test('an expired, a tampered and a malformed reset link get the same refusal and change nothing', async () => {
  const tampered = await requestReset();
  const chosen = `new-${randomBytes(12).toString('base64url')}`;
  const unchecked = browser();
  const answers = {
    tamperedSecret: await browser().op('/password-reset/complete', { token: tamper(tampered, 'secret'), newPassword: chosen }),
    tamperedSelector: await browser().op('/password-reset/complete', { token: tamper(tampered, 'selector'), newPassword: chosen }),
    malformed: await browser().op('/password-reset/complete', { token: 'not-a-link-token', newPassword: chosen }),
    notCanonical: await unchecked.op('/password-reset/complete', { token: nonCanonical(tampered), newPassword: chosen }),
  };
  assert.notInclude(unchecked.exchanges.join('\n'), 'password-reset/browser/complete', 'refused before the backend');
  const expiring = await requestReset();
  await advanceHostClock(6 * 60);
  const expired = await browser().op('/password-reset/complete', { token: expiring, newPassword: chosen });
  for (const [label, answer] of Object.entries({ ...answers, expired })) {
    assert.deepEqual([answer.status, answer.body.code], [400, 'Authentication.InvalidProof'], label);
  }
  assert.isTrue(await signsIn(resetPassword));
  assert.isFalse(await signsIn(chosen));
});

test('a product route that catches the 0.29 FormatException answers a non-canonical token with the uniform 400, called directly', async () => {
  const { token, userId } = await signUp();
  const response = await fetch(`${backend}/contract/sign-ups/confirm`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bff-secret': bffSecret },
    body: JSON.stringify({ token: nonCanonical(token) }),
  });
  assert.equal(response.status, 400);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'Authentication.InvalidProof');
  assert.equal(await confirmations(userId), 0);
});

test('an email login link signs in once from the browser that asked for it, against the real host', async () => {
  const person = browser();
  const asked = await person.op('/login/email-link', { login: resetLogin });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const { page, token } = await mailedLink(resetLogin);
  assert.equal(page, '/login/link');
  assert.match(token, tasselliLinkToken, 'the email login token is a canonical one-time intent token');

  // A token of the wrong spelling never reaches the backend.
  const odd = await person.op('/login/email-link/complete', { token: nonCanonical(token) });
  assert.deepEqual([odd.status, odd.body.code], [400, 'Bff.InvalidInput']);
  assert.notInclude(person.exchanges.join('\n'), 'email-link/complete');

  // Another browser cannot use it (SameClient, Tasselli's default).
  const elsewhere = await browser().op('/login/email-link/complete', { token });
  assert.deepEqual([elsewhere.status, elsewhere.body.code], [400, 'Authentication.InvalidProof']);

  const signedIn = await person.op('/login/email-link/complete', { token });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  assert.equal(signedIn.body.state.status, 'authenticated');
  assert.equal(signedIn.body.state.identity.userId, '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b');

  const again = await browser().op('/login/email-link/complete', { token });
  assert.deepEqual([again.status, again.body.code], [400, 'Authentication.InvalidProof']);
});

test('the real v2 state: a lowercase Guid subject, the product profile checked against it, a view, and a mismatch never paints a person', async () => {
  const person = browser();
  await person.signIn();
  const state = await person.state();
  assert.equal(state.status, 'authenticated');
  assert.equal(state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  assert.match(state.identity.session.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual(state.identity.product, { profileId: state.identity.userId, locale: 'en' });
  assert.notProperty(state.identity, 'actor');
  assert.deepEqual(state.view, { factors: ['totp', 'passkey'], securityReset: false });

  const toggle = async (on: boolean) => {
    const response = await fetch(`${backend}/contract/test/profile-mismatch/${on}`, { method: 'POST' });
    assert.equal(response.status, 204);
  };
  await toggle(true);
  try {
    const refused = await person.state(502);
    assert.deepEqual({ status: refused.status, error: refused.error }, { status: 'unavailable', error: { code: 'Bff.InvalidBackendResponse', status: 502 } });
    assert.notProperty(refused, 'identity');
    assert.notInclude(JSON.stringify(refused), '00000000-0000-0000-0000-000000000000', 'the refused answer is not echoed');
    // Fail closed: while the product refuses the state, no signed-in ceremony reads or writes on the backend session,
    // and its answer is the same redacted refusal, with no person in it.
    const read = await person.send(person.bff.operation('/factors'), { url: `${publicOrigin}/api/factors` });
    const answered = await read.json();
    assert.deepEqual([read.status, answered.code], [502, 'Bff.InvalidBackendResponse']);
    assert.notInclude(JSON.stringify(answered), state.identity.userId);
    const change = await person.op('/password/change', { currentPassword: password, newPassword: `${password}-changed` });
    assert.deepEqual([change.status, change.body.code], [502, 'Bff.InvalidBackendResponse']);
    assert.notInclude(person.exchanges.join('\n'), '/auth/identity/factors');
    assert.notInclude(person.exchanges.join('\n'), '/auth/identity/password');
  } finally {
    await toggle(false);
  }
  assert.equal((await person.state()).status, 'authenticated');
  // The password did not change.
  await browser().signIn();
});

test('the public state route answers a real 502 with no person for a version 1, upper-case or actor-broken state from the host', async () => {
  // The product shapes its state answer; a refused state is never shaped.
  let shaped = 0;
  const person = browser({ shapeState: ({ state }) => ((shaped += 1), { body: { ...state, shaped: true } }) });
  // Signed in through the provider: no password attempt counts against the logins' limits.
  await person.state();
  const login = await providerCallback(person, 'stub');
  await person.send(person.bff.oidcCallback('stub'), { url: login.url.href });
  const completed = await person.op('/login/oidc/complete');
  assert.equal(completed.status, 200, JSON.stringify(completed.body));
  const good = await person.state();
  assert.deepEqual([good.status, good.shaped], ['authenticated', true]);
  for (const mode of ['v1', 'upper', 'null-actor', 'malformed-actor']) {
    assert.equal((await fetch(`${backend}/contract/test/rewrite-next-state/${mode}`, { method: 'POST' })).status, 204);
    const before = shaped;
    const response = await person.send(person.bff.getState);
    const text = await response.text();
    assert.equal(response.status, 502, mode);
    assert.equal(shaped, before, `${mode}: not shaped`);
    assert.notProperty(JSON.parse(text), 'shaped', mode);
    assert.equal(response.headers.get('cache-control'), 'private, no-store', mode);
    const body = JSON.parse(text);
    assert.deepEqual([body.status, body.error, body.code], ['unavailable', { code: 'Bff.InvalidBackendResponse', status: 502 }, 'Bff.InvalidBackendResponse'], mode);
    assert.notProperty(body, 'identity', mode);
    assert.notProperty(body, 'view', mode);
    assert.notInclude(text.toLowerCase(), good.identity.userId, mode);
    assert.match(body.csrf, /^[A-Za-z0-9_-]{43}$/, mode);
    // The next canonical answer reads as before: the session itself was never touched.
    assert.equal((await person.state()).status, 'authenticated', mode);
  }
});

test('a product bridge with the Google- and Microsoft-profile providers: prepare, begin, callback and resume sign the linked person in, with the continuation never in the browser', async () => {
  for (const provider of ['stub', 'stub-ms'] as const) {
    const b = browser();
    await b.state();
    const flow = await providerCallback(b, provider, `/oidc/${provider}/bridge`);
    const held = (await b.context()).pending!;
    assert.equal(held.phase, 'provider', provider);
    const continuation = held.continuation as string;
    assert.match(continuation, /^[A-Za-z0-9_-]{43}$/);
    const early = await b.op('/oidc/resume');
    assert.deepEqual([early.status, early.body.code], [409, 'Bff.FlowExpired'], 'no resume before the provider returned');
    const back = await b.send(b.bff.oidcCallback(provider), { url: flow.url.href });
    assert.deepEqual([back.status, back.headers.get('location')], [303, '/login/oidc'], provider);
    const waiting = await b.state();
    assert.deepEqual(waiting.oidc, { provider, purpose: 'login', outcome: 'completed', next: 'resume' }, provider);
    assert.equal(waiting.status, 'anonymous');
    const resumed = await b.op('/oidc/resume');
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    assert.equal(resumed.body.state.status, 'authenticated');
    assert.equal(resumed.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
    assert.isUndefined((await b.context()).pending, 'the sign-in ended the flow');
    assert.deepEqual(Object.keys((await b.context()).cookies).filter((name) => !name.startsWith(prefix)), [], 'no bridge cookie outlives the flow');
    const trail = b.exchanges.join('\n');
    for (const step of [`POST /contract/bridge/${provider}/prepare 200`, `POST /contract/bridge/${provider}/begin 302`, `GET /auth/oidc/callback/${provider} 302`, 'POST /contract/bridge/resume 200']) assert.include(trail, step, provider);
    // The continuation stayed server-side: no browser-facing answer carried it.
    assert.notInclude(JSON.stringify([waiting, resumed.body]), continuation);
    assert.deepEqual([(await b.op('/oidc/resume')).body.code], ['Bff.FlowExpired'], 'spent');
  }
});

test('a product bridge for an unlinked person asks for a registration (its answer naming a null proof), finished with the mailed code; the browser cannot supply a continuation and another browser has no flow', async () => {
  const b = browser();
  await b.state();
  assert.equal((await fetch(`${backend}/contract/test/idp/next-unlinked`, { method: 'POST' })).status, 204);
  const flow = await providerCallback(b, 'stub', '/oidc/stub/bridge');
  await b.send(b.bff.oidcCallback('stub'), { url: flow.url.href });
  const forged = await b.op('/oidc/resume', { token: 'from-the-browser-0000000000000' });
  assert.deepEqual([forged.status, forged.body.code], [400, 'Bff.InvalidInput'], 'the continuation is never a browser field');
  const resumed = await b.op('/oidc/resume');
  assert.deepEqual([resumed.status, resumed.body.value], [200, { status: 'registration-required' }], JSON.stringify(resumed.body));
  assert.include(b.answers.find((answer) => answer.path === '/contract/bridge/resume')!.text, '"proof":null', 'the host answered a null proof');
  assert.equal((await b.context()).pending?.phase, 'registration');

  // Another browser holds no flow: nothing is sent for it.
  const other = browser();
  await other.state();
  const stranger = await other.op('/oidc/registration', { username: 'stranger@contract.test' });
  assert.deepEqual([stranger.status, stranger.body.code], [409, 'Bff.FlowExpired']);
  assert.notInclude(other.exchanges.join('\n'), '/contract/bridge/registration');

  const email = `bridge-${Date.now()}@contract.test`;
  const registration = await b.op('/oidc/registration', { username: email });
  assert.equal(registration.status, 200, JSON.stringify(registration.body));
  const mail = (await (await fetch(`${backend}/contract/test/outbox?to=${encodeURIComponent(email)}`)).json()) as { text: string };
  const code = /([0-9]{6})/.exec(mail.text)![1]!;
  const wrong = await b.op('/oidc/registration/complete', { token: code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.status, 400);
  assert.equal((await b.context()).pending?.phase, 'registration', 'a wrong code keeps the flow');
  const complete = await b.op('/oidc/registration/complete', { token: code });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.state.status, 'authenticated');
  assert.notEqual(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f', 'a new person');
  assert.match(complete.body.state.identity.userId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.isUndefined((await b.context()).pending);
  const registrations = (await (await fetch(`${backend}/contract/test/bridge`)).json()) as { registrations: number };
  assert.equal(registrations.registrations, 1);
});

test('a product bridge link resumes with the status and null proof the product writes after saving the link, and the session stays', async () => {
  const b = browser();
  await b.state();
  const login = await providerCallback(b, 'stub', '/oidc/stub/bridge');
  await b.send(b.bff.oidcCallback('stub'), { url: login.url.href });
  assert.equal((await b.op('/oidc/resume')).body.state.status, 'authenticated');
  const link = await providerCallback(b, 'stub', '/oidc/stub/bridge-link');
  await b.send(b.bff.oidcCallback('stub'), { url: link.url.href });
  const resumed = await b.op('/oidc/resume');
  assert.deepEqual([resumed.status, resumed.body.value], [200, { status: 'linked' }], JSON.stringify(resumed.body));
  assert.include(b.answers.filter((answer) => answer.path === '/contract/bridge/resume').at(-1)!.text, '"proof":null', 'the host answered a null proof');
  assert.equal(resumed.body.state.status, 'authenticated', 'the session is untouched');
  assert.isUndefined((await b.context()).pending, 'the link ended the flow');
  assert.isUndefined((await b.context()).stepUp, 'nothing was held');
});

// The session list and revoke by id (Tasselli 0.30 and later; a 0.29 host has no list route).
const tasselliVersion = process.env.CONTRACT_TASSELLI_VERSION ?? '0.32.0';
const [major = 0, minor = 0, patch = 0] = tasselliVersion.split(/[.-]/).map(Number);
const listsSessions = major > 0 || minor >= 30;
// Tasselli 0.34: the host registers conditional access (a zone over the test address) and action confirmation.
const hasAccess = process.env.CONTRACT_ACCESS === '1';

// Tasselli 0.34's conditional access: the state names the host zone the address the BFF forwarded is inside, and a host
// without the policy writes no access member.
test.runIf(hasAccess)('the state carries the access member: the host zone of the forwarded address, none outside every zone', async () => {
  const inside = browser();
  const signedIn = await inside.signIn();
  // The host registers the remembered factor too: its members are there, and say nothing is remembered yet.
  const zoneOnly = ({ zone, reason }: { zone: unknown; reason: unknown }) => ({ zone, reason });
  assert.deepEqual(zoneOnly(signedIn.body.state.identity.access), { zone: { id: 'contract-network', displayName: 'Contract network' }, reason: null });
  assert.deepEqual(zoneOnly((await inside.state()).identity.access), { zone: { id: 'contract-network', displayName: 'Contract network' }, reason: null });
  assert.deepEqual([signedIn.body.state.identity.access.rememberedFactor.active, signedIn.body.state.identity.access.relaxations], [false, ['rememberedFactor']]);
  const outside = browser({ clientAddress: '198.51.100.20' });
  assert.deepEqual(zoneOnly((await outside.signIn()).body.state.identity.access), { zone: null, reason: null });
  assert.notInclude(JSON.stringify((await outside.state()).identity.access), '203.0.113', 'no network is ever on the wire');
});

test.runIf(!hasAccess)('a host without the access policy writes no access member and the state stays as it was', async () => {
  const b = browser();
  const signedIn = await b.signIn();
  assert.notProperty(signedIn.body.state.identity, 'access');
  assert.notProperty((await b.state()).identity, 'access');
});

async function listSessions(b: ReturnType<typeof browser>) {
  const response = await b.send(b.bff.operation('/sessions'), { url: `${publicOrigin}/api/sessions` });
  return { status: response.status, body: await response.json() };
}

test.runIf(listsSessions)('the session list names this browser first, revokes another session by id and lists it no more', async () => {
  const a = browser();
  const other = browser();
  const mine = (await a.signIn()).body.state.identity.session.id as string;
  // The browser's user agent, with a control character the Kit strips, reaches the host on the login.
  const agent = 'Mozilla/5.0 (X11; Linux x86_64) ContractBrowser/1.0';
  const signedIn = await other.op('/login/password', { login, password }, { headers: { 'user-agent': `${agent}\u0007` } });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  const theirs = signedIn.body.state.identity.session.id as string;

  const listed = await listSessions(a);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const sessions = listed.body.value.sessions as Array<Record<string, unknown>>;
  assert.equal(sessions[0]!.id, mine, 'this browser comes first');
  assert.isTrue(sessions[0]!.current);
  const entry = sessions.find((item) => item.id === theirs);
  assert.ok(entry, 'the other browser is listed');
  assert.isFalse(entry!.current);
  assert.isFalse(entry!.impersonation);
  assert.equal(entry!.profile, 'browser');
  assert.equal((entry!.loginInformation as { userAgent: string }).userAgent, agent, 'the session records the browser, not the BFF');
  assert.equal(sessions.filter((item) => item.current).length, 1);
  assert.sameMembers(Object.keys(entry!), ['id', 'profile', 'clientId', 'createdAt', 'lastRefreshedAt', 'absoluteExpiresAt', 'refreshExpiresAt', 'persistent', 'current', 'impersonation', 'loginInformation']);
  assert.notInclude(a.answers.filter((answer) => answer.path === '/auth/session/browser/sessions').at(-1)!.text, 'ipAddress', 'no address on the wire');

  const revoked = await a.op('/session/revoke', { sessionId: theirs });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.state.status, 'authenticated', 'this browser stays signed in');
  assert.include(a.exchanges, `POST /auth/session/browser/revoke/${theirs} 204`);
  const after = await listSessions(a);
  assert.isUndefined((after.body.value.sessions as Array<{ id: string }>).find((item) => item.id === theirs), 'the revoked session is gone');
  const ended = await other.state();
  assert.equal(ended.status, 'anonymous', 'the other browser is signed out');
});

test.runIf(listsSessions)('past the revocation age a revoke by id asks for a step-up and succeeds with one proof in the header', async () => {
  const a = browser();
  const other = browser();
  await a.signIn();
  const theirs = (await other.signIn()).body.state.identity.session.id as string;
  // Older than the default revocation age (ten minutes).
  await advanceHostClock(11 * 60);
  const refused = await a.op('/session/revoke', { sessionId: theirs });
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], JSON.stringify(refused.body));
  const proof = await a.op('/reauthentication/password', { password });
  assert.equal(proof.status, 200, JSON.stringify(proof.body));
  const spent = (await a.context()).stepUp!.token;
  const revoked = await a.op('/session/revoke', { sessionId: theirs });
  assert.equal(revoked.status, 200, `${JSON.stringify(revoked.body)}\n${a.exchanges.join('\n')}`);
  assert.include(a.exchanges, `POST /auth/session/browser/revoke/${theirs} 204 (proof)`);
  assert.isFalse(a.exchanges.some((line) => line.startsWith('POST /auth/session/browser/elevate')), 'a revocation sends the proof itself, never through a window');
  const after = (await a.context()).stepUp;
  assert.ok(!after || after.used === true, 'the proof is spent and never sent again');
  assert.equal((await other.state()).status, 'anonymous', 'the other browser is signed out');

  // The spent proof, sent again for another session, is refused by the host and asks for a new verification.
  const third = browser();
  const another = (await third.signIn()).body.state.identity.session.id as string;
  await a.within(async (event, context) => {
    context.stepUp = { token: spent, expiresAt: Date.now() + 30_000, binding: a.bff.session.strategy.binding?.(event, context) ?? null };
  });
  const replayed = await a.op('/session/revoke', { sessionId: another });
  assert.deepEqual([replayed.status, replayed.body.code], [409, 'Bff.StepUpRequired'], JSON.stringify(replayed.body));
  assert.match(a.exchanges.at(-1)!, new RegExp(`^POST /auth/session/browser/revoke/${another} 400 \\(proof\\) Authentication.InvalidProof$`));
  assert.equal((await third.state()).status, 'authenticated', 'nothing was revoked with the spent proof');
});

test.runIf(listsSessions)('past the revocation age an elevation window alone does not revoke a session', async () => {
  const a = browser();
  const other = browser();
  await a.signIn();
  const theirs = (await other.signIn()).body.state.identity.session.id as string;
  await advanceHostClock(11 * 60);
  // A proof opens the window on a route that accepts one.
  await a.op('/reauthentication/password', { password });
  const approved = await a.within((event, context) => a.bff.elevation.stepUpWrite(event, context, '/contract/orders/approve', {}, { method: 'POST' }));
  assert.equal(approved.status, 200);
  assert.ok((await a.state()).identity.session.elevation, 'the window is open');
  // Revocation takes no window: without a proof in the header the host refuses.
  const refused = await failure(a.within((event, context) => a.bff.session.revokeSession!(event, context, theirs)));
  assert.deepEqual([refused.code, refused.status], ['Authentication.StepUpRequired', 401]);
  const viaTable = await a.op('/session/revoke', { sessionId: theirs });
  assert.deepEqual([viaTable.status, viaTable.body.code], [409, 'Bff.StepUpRequired'], 'the ceremony asks for a new verification too');
  assert.equal((await other.state()).status, 'authenticated');
});

test.runIf(listsSessions)('past the revocation age signing out the other sessions succeeds with one proof in the header', async () => {
  const a = browser();
  const other = browser();
  await a.signIn();
  await other.signIn();
  await advanceHostClock(11 * 60);
  const refused = await a.op('/session/revoke-others');
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], JSON.stringify(refused.body));
  await a.op('/reauthentication/password', { password });
  const done = await a.op('/session/revoke-others');
  assert.equal(done.status, 200, `${JSON.stringify(done.body)}\n${a.exchanges.join('\n')}`);
  assert.include(a.exchanges, 'POST /auth/session/browser/revoke-others 204 (proof)');
  assert.equal(done.body.state.status, 'authenticated', 'this browser stays signed in');
  assert.equal((await other.state()).status, 'anonymous');
});

test.runIf(listsSessions)('revoking this browser session signs out through logout and leaves the other session alone', async () => {
  const a = browser();
  const other = browser();
  const mine = (await a.signIn()).body.state.identity.session.id as string;
  await other.signIn();
  const answer = await a.op('/session/revoke', { sessionId: mine });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.body.state.status, 'anonymous');
  assert.include(a.exchanges, 'POST /auth/session/browser/logout 204');
  assert.isFalse(a.exchanges.some((line) => line.includes('/revoke/')), 'the current session never goes to revoke by id');
  assert.deepEqual(Object.keys((await a.context()).cookies), [], 'the backend session is forgotten');
  assert.equal((await other.state()).status, 'authenticated');
});

test.runIf(!listsSessions)('a host without the session list answers its read with the backend refusal and the session stays', async () => {
  const a = browser();
  await a.signIn();
  const listed = await listSessions(a);
  assert.equal(listed.body.source, 'backend', JSON.stringify(listed.body));
  assert.deepEqual([listed.status, listed.body.code], [404, 'Backend.RequestFailed']);
  assert.equal((await a.state()).status, 'authenticated');
});

test('revoking an unknown id or another person\'s session by id ends nothing', async () => {
  const a = browser();
  await a.signIn();
  const someone = browser();
  const theirs = await someone.op('/login/password', { login: resetLogin, password: resetPassword });
  assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
  const theirSession = theirs.body.state.identity.session.id as string;
  for (const sessionId of ['00000000-0000-4000-8000-000000000000', theirSession]) {
    const answer = await a.op('/session/revoke', { sessionId });
    // Tasselli scopes revoke by id to the caller's own sessions: another id matches nothing and still answers 204.
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(answer.body.state.status, 'authenticated', 'the caller stays signed in');
  }
  assert.equal((await someone.state()).status, 'authenticated', 'the other person is still signed in');
});

// Tasselli 0.30 runtime external login on its fixed callback (the host's runtime providers, answered by the synthetic
// identity provider): begin, navigate, callback through oidcCallback() and the Tasselli login finish.
const runtimeLogin = listsSessions;

// Tasselli's own provider reauthentication routes (AddTasselliIdentityOidcReauthentication, 0.33 and later).
const reauthenticatesProviders = major > 0 || minor >= 33;
const providerOnlyId = '1d3f5b7a-9c2e-4a6b-8f1d-7a9c2e4b6d8f';

// Tasselli 0.33.1 takes a reauthentication return page with a query; 0.33.0 refuses it and the Kit sends the path alone.
const returnsWithQuery = major > 0 || minor > 33 || (minor === 33 && patch >= 1);

test.runIf(reauthenticatesProviders)('a provider reauthentication comes back to the page that asked, query included, and the state says the proof is held', async () => {
  const b = browser();
  await b.state();
  const nextProviderOnly = async () => assert.equal((await fetch(`${backend}/contract/test/idp/next-provider-only`, { method: 'POST' })).status, 204);
  await nextProviderOnly();
  const login = await providerCallback(b, 'stub');
  await b.send(b.bff.oidcCallback('stub'), { url: login.url.href });
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');
  assert.notProperty(await b.state(), 'stepUpProof');

  const page = '/settings/security/devices?tab=authenticator&from=%2Bmenu';
  const refused = await b.op('/reauthentication/external/stub/begin', { returnPath: '/settings?next=%2F%2Fevil.example' });
  assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput']);
  await nextProviderOnly();
  const flow = await providerCallback(b, 'stub', '/reauthentication/external/stub/begin', { returnPath: page });
  const begins = b.exchanges.filter((line) => line.startsWith('POST /auth/identity/reauthentication/external/stub/begin'));
  assert.deepEqual(begins, returnsWithQuery ? ['POST /auth/identity/reauthentication/external/stub/begin 200'] : ['POST /auth/identity/reauthentication/external/stub/begin 400 Authentication.InvalidInput', 'POST /auth/identity/reauthentication/external/stub/begin 200']);
  const back = await b.send(b.bff.oidcCallback('stub'), { url: flow.url.href });
  assert.equal(back.headers.get('location'), page);
  const complete = await b.op('/reauthentication/external/complete');
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  const held = await b.context();
  const shown = await b.state();
  assert.deepEqual(shown.stepUpProof, { expiresAt: new Date(held.stepUp!.expiresAt as number).toISOString() });
  assert.equal((await b.op('/session/sign-out')).status, 200);
});

test.runIf(reauthenticatesProviders)('a provider-only person proves the first factor at the provider, the Kit holds the proof, and the authenticator enrollment raises the session, against the real host', async () => {
  const b = browser();
  await b.state();
  const nextProviderOnly = async () => assert.equal((await fetch(`${backend}/contract/test/idp/next-provider-only`, { method: 'POST' })).status, 204);
  await nextProviderOnly();
  const login = await providerCallback(b, 'stub');
  await b.send(b.bff.oidcCallback('stub'), { url: login.url.href });
  const signedIn = await b.op('/login/oidc/complete');
  assert.equal(signedIn.body.state.identity.userId, providerOnlyId, JSON.stringify(signedIn.body));
  const identity = signedIn.body.state.identity;
  assert.deepEqual([identity.session.assurance, identity.factors.password, identity.reauthentication], ['primary', false, { password: false, providers: ['stub'] }]);

  await nextProviderOnly();
  const flow = await providerCallback(b, 'stub', '/reauthentication/external/stub/begin');
  const sent = b.exchanges.find((line) => line.startsWith('POST /auth/identity/reauthentication/external/stub/begin'));
  assert.equal(sent, 'POST /auth/identity/reauthentication/external/stub/begin 200');
  const back = await b.send(b.bff.oidcCallback('stub'), { url: flow.url.href });
  assert.equal(back.headers.get('location'), '/settings/security');
  assert.ok((await b.context()).cookies[`${prefix}reauthentication`], 'the handoff stays server-side');
  assert.notInclude(b.writes, `${prefix}reauthentication`, 'and never reaches the browser');
  const returned = await b.state();
  assert.deepEqual(returned.oidc, { provider: 'stub', purpose: 'reauthenticate', outcome: 'completed' }, b.exchanges.join('\n'));
  assert.notProperty(returned, 'flowError');

  const complete = await b.op('/reauthentication/external/complete');
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.notProperty(complete.body, 'value');
  const held = await b.context();
  assert.isString(held.stepUp?.token, 'the Kit holds the Primary proof');
  assert.notInclude(JSON.stringify(complete.body), held.stepUp!.token as string);
  assert.notProperty(held.cookies, `${prefix}reauthentication`, 'Tasselli deleted the spent handoff');
  const replay = await b.op('/reauthentication/external/complete');
  assert.deepEqual([replay.status, replay.body.code], [409, 'Bff.FlowExpired']);
  assert.equal(b.exchanges.filter((line) => line.startsWith('POST /auth/identity/reauthentication/external/complete')).length, 1, 'the replay reached no backend');

  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  assert.include(b.exchanges, 'POST /auth/identity/factors/totp/enrollment 200 (proof)');
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(begun.body.value.sharedSecret as string, await hostNow()) });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  assert.isFalse(enrolled.body.value.signInAgainForMfa, 'no new sign-in for MFA');
  const raised = (await b.state()).identity;
  assert.deepEqual([raised.session.id, raised.session.assurance], [identity.session.id, 'multiFactor']);
  assert.equal((await b.op('/session/sign-out')).status, 200);
});

test.runIf(reauthenticatesProviders)('a provider answer for another person is refused by the real host at the callback: rejected, no flowError, and the proof write sends nothing', async () => {
  const b = browser();
  await b.state();
  const login = await providerCallback(b, 'stub');
  await b.send(b.bff.oidcCallback('stub'), { url: login.url.href });
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');
  assert.equal((await fetch(`${backend}/contract/test/idp/next-unlinked`, { method: 'POST' })).status, 204);
  const flow = await providerCallback(b, 'stub', '/reauthentication/external/stub/begin');
  await b.send(b.bff.oidcCallback('stub'), { url: flow.url.href });
  const failed = await b.state();
  assert.equal(failed.oidc?.outcome, 'rejected', b.exchanges.join('\n'));
  assert.equal(failed.oidc?.purpose, 'reauthenticate');
  assert.ok(failed.oidc?.code);
  assert.notProperty(failed, 'flowError');
  assert.equal(failed.status, 'authenticated', 'the session is untouched');
  const complete = await b.op('/reauthentication/external/complete');
  assert.deepEqual([complete.status, complete.body.code], [409, 'Bff.FlowExpired']);
  assert.notInclude(b.exchanges.join('\n'), '/reauthentication/external/complete');
  assert.isUndefined((await b.context()).stepUp);
});

test.runIf(!reauthenticatesProviders)('a host before Tasselli 0.33 answers the provider reauthentication begin with its 404 and the Kit holds no flow', async () => {
  const b = browser();
  await b.state();
  const login = await providerCallback(b, 'stub');
  await b.send(b.bff.oidcCallback('stub'), { url: login.url.href });
  const signedIn = await b.op('/login/oidc/complete');
  assert.equal(signedIn.body.state.status, 'authenticated');
  assert.include(signedIn.body.state.identity.reauthentication.providers, 'stub', 'the state lists the linked provider on a host without the route');
  const begin = await b.op('/reauthentication/external/stub/begin');
  assert.equal(begin.status, 404, JSON.stringify(begin.body));
  assert.isUndefined((await b.context()).pending);
  const complete = await b.op('/reauthentication/external/complete');
  assert.deepEqual([complete.status, complete.body.code], [409, 'Bff.FlowExpired']);
  assert.notInclude(b.exchanges.join('\n'), '/reauthentication/external/complete');
});

async function runtimeFlow(b: ReturnType<typeof browser>, provider: 'runtime-query' | 'runtime-post' | 'runtime-disabled' | 'runtime-own' | 'runtime-ownpost', operation = `/oidc/${provider}/begin`, returnPath = externalCallback) {
  const begin = await b.op(operation);
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  const navigate = await b.send(b.bff.navigate, { url: `${publicOrigin}/api/oidc/navigate` });
  assert.equal(navigate.status, 303);
  const authorization = new URL(navigate.headers.get('location')!);
  assert.equal(authorization.origin, 'https://idp.contract.test');
  assert.equal(authorization.searchParams.get('redirect_uri'), `${publicOrigin}${returnPath}`, 'the provider returns to its callback');
  assert.equal(authorization.searchParams.get('response_mode'), provider.endsWith('post') ? 'form_post' : null);
  const signedIn = await fetch(`${backend}/contract/test/idp/authorize`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: authorization.href }) });
  assert.equal(signedIn.status, 200);
  const { code } = (await signedIn.json()) as { code: string };
  const query = new URL(`${publicOrigin}${returnPath}`);
  query.searchParams.set('code', code);
  query.searchParams.set('state', authorization.searchParams.get('state')!);
  return { code, state: authorization.searchParams.get('state')!, query };
}

// A provider's form_post to the fixed callback: cross-site, from the provider's origin, with the flow cookie.
function formPost(b: ReturnType<typeof browser>, fields: Record<string, string>, origin = 'https://idp.contract.test') {
  return b.send(b.bff.oidcCallback(), {
    url: `${publicOrigin}${externalCallback}`,
    method: 'POST',
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
    crossSite: true,
  });
}

const intentCookie = /^__Host-tasselli\.external\.(?!correlation\.|nonce\.)[A-Za-z0-9_-]+$/;

test.runIf(runtimeLogin)('a runtime provider signs in through the fixed callback by query: the begin cookies stay with the flow and Tasselli finishes the login', async () => {
  const b = browser();
  await b.state();
  assert.throws(() => b.bff.oidcCallback('runtime-query'), TypeError);
  const flow = await runtimeFlow(b, 'runtime-query');
  const pending = await b.context();
  assert.equal(pending.pending?.kind, 'oidc');
  const names = pending.pending!.cookies as string[];
  assert.ok(names.some((name) => intentCookie.test(name)), `the intent cookie is held with the flow: ${names.join(', ')}`);
  assert.ok(names.some((name) => name.startsWith('__Host-tasselli.external.correlation.')), `the correlation cookie is held: ${names.join(', ')}`);
  assert.ok(names.some((name) => name.startsWith('__Host-tasselli.external.nonce.')), `the nonce cookie is held: ${names.join(', ')}`);

  const callback = await b.send(b.bff.oidcCallback(), { url: flow.query.href });
  assert.equal(callback.status, 303);
  assert.equal(new URL(callback.headers.get('location')!, publicOrigin).pathname, '/login/oidc', 'the host answered a local redirect');
  const returned = await b.state();
  assert.isNotOk(returned.flowError, `the callback succeeded: ${returned.flowError}`);
  assert.notOk(Object.keys((await b.context()).cookies).some((name) => intentCookie.test(name)), 'the host spent the intent cookie');

  const complete = await b.op('/login/oidc/complete');
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  assert.deepEqual(b.exchanges, [
    'GET /auth/session/browser/context 200',
    'POST /contract/external/runtime-query/begin 302',
    'GET /auth/external/callback 302',
    'POST /auth/identity/login/browser/oidc/complete 200',
    'GET /auth/identity/state 200',
  ]);
  assert.ok(b.writes.every((name) => name === contextCookie || name === flowCookie), `the browser got only the context and flow cookies: ${b.writes.join(', ')}`);

  await b.send(b.bff.oidcCallback(), { url: flow.query.href });
  assert.equal(b.exchanges.filter((line) => line.includes(externalCallback)).length, 1, 'a replayed callback reaches no backend');
});

// Two runtime providers with UseOwnCallback (scripts/contract.mjs registers them from 0.40): the host answers each only on
// its own address, the SHA-256 of tenant, zero byte and provider, and the Kit forwards the one the answer arrived on.
const ownCallback = process.env.CONTRACT_OWN_CALLBACK === '1';
const ownAddressOf = (provider: string) => `/auth/external/return/${createHash('sha256').update(`\0${provider}`).digest('hex')}`;

for (const provider of ['runtime-own', 'runtime-ownpost'] as const) {
  test.runIf(ownCallback)(`${provider} signs in on its own return address; the shared one and that of the other provider are refused and keep the flow`, async () => {
    const own = ownAddressOf(provider);
    const other = ownAddressOf(provider === 'runtime-own' ? 'runtime-ownpost' : 'runtime-own');
    const method = provider === 'runtime-own' ? 'GET' : 'POST';
    const b = browser();
    await b.state();
    const flow = await runtimeFlow(b, provider, undefined, own);
    const answer = (path: string) => {
      const handler = path === externalCallback ? b.bff.oidcCallback() : b.bff.oidcOwnCallback();
      if (method === 'GET') return b.send(handler, { url: `${publicOrigin}${path}${flow.query.search}` });
      return b.send(handler, {
        url: `${publicOrigin}${path}`,
        method,
        headers: { origin: 'https://idp.contract.test', 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ code: flow.code, state: flow.state }).toString(),
        crossSite: true,
      });
    };

    for (const path of [externalCallback, other]) {
      assert.equal((await answer(path)).status, 303);
      assert.equal((await b.state()).flowError, 'Authentication.ExternalRejected', path);
      assert.equal((await b.context()).pending?.kind, 'oidc', 'the refusal kept the flow');
    }
    const callback = await answer(own);
    assert.equal(new URL(callback.headers.get('location')!, publicOrigin).pathname, '/login/oidc');
    assert.isNotOk((await b.state()).flowError);
    const complete = await b.op('/login/oidc/complete');
    assert.equal(complete.status, 200, JSON.stringify(complete.body));
    assert.equal(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
    assert.deepEqual(
      b.exchanges.filter((line) => line.includes('/auth/external/')),
      [`${method} ${externalCallback} 401 Authentication.ExternalRejected`, `${method} ${other} 401 Authentication.ExternalRejected`, `${method} ${own} 302`],
    );
  });
}

for (const sameSite of ['lax', 'none'] as const) {
  test.runIf(runtimeLogin)(`a runtime provider's form_post reaches the fixed callback with the flow cookie and an apple-style user field, context cookie SameSite=${sameSite}`, async () => {
    const b = browser({ contextSameSite: sameSite });
    await b.state();
    const flow = await runtimeFlow(b, 'runtime-post');
    // Apple adds the person's name as JSON on the first consent; the host takes it among its 16 form values.
    const fields = { code: flow.code, state: flow.state, user: JSON.stringify({ name: { firstName: 'Ada', lastName: 'Example' }, email: 'person@contract.test' }) };
    const held = b.jar.get(flowCookie)!;
    assert.equal(held.sameSite, 'none');

    await formPost(b, fields, 'https://appleid.apple.com');
    if (sameSite === 'lax') {
      b.jar.delete(flowCookie);
      await formPost(b, fields);
      b.jar.set(flowCookie, held);
    }
    assert.notInclude(b.exchanges.join('\n'), externalCallback, 'a post from another origin, or without the flow cookie, reaches no backend');

    const callback = await formPost(b, fields);
    assert.equal(callback.status, 303);
    assert.equal(new URL(callback.headers.get('location')!, publicOrigin).pathname, '/login/oidc');
    assert.isFalse(b.jar.has(flowCookie), 'the finished flow dropped its cookie');
    assert.isNotOk((await b.state()).flowError);
    const complete = await b.op('/login/oidc/complete');
    assert.equal(complete.status, 200, JSON.stringify(complete.body));
    assert.equal(complete.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
    assert.deepEqual(b.exchanges, [
      'GET /auth/session/browser/context 200',
      'POST /contract/external/runtime-post/begin 302',
      'POST /auth/external/callback 302',
      'POST /auth/identity/login/browser/oidc/complete 200',
      'GET /auth/identity/state 200',
    ]);

    b.jar.set(flowCookie, held);
    await formPost(b, fields);
    assert.equal(b.exchanges.filter((line) => line.includes(externalCallback)).length, 1, 'a replayed flow cookie reaches no backend');
  });
}

test.runIf(runtimeLogin)('the host refuses a callback by the other method or over its form limits; the flow stays and the real callback then finishes', async () => {
  const b = browser();
  await b.state();
  const query = await runtimeFlow(b, 'runtime-query');
  // The query provider's answer posted as a form: the host takes only the method its definition names.
  // The host's refusal is the flow's error, as for a fixed provider.
  await formPost(b, { code: query.code, state: query.state });
  let state = await b.state();
  assert.equal(state.flowError, 'Authentication.ExternalRejected');
  assert.equal((await b.context()).pending?.kind, 'oidc', 'the flow stays');
  await b.send(b.bff.oidcCallback(), { url: query.query.href });
  assert.isNotOk((await b.state()).flowError, 'the real callback cleared the error');
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');

  const c = browser();
  await c.state();
  const post = await runtimeFlow(c, 'runtime-post');
  const url = new URL(`${publicOrigin}${externalCallback}`);
  url.searchParams.set('code', post.code);
  url.searchParams.set('state', post.state);
  await c.send(c.bff.oidcCallback(), { url: url.href });
  assert.equal((await c.state()).flowError, 'Authentication.ExternalRejected', 'a form_post provider answered by query');
  // Seventeen values: within the Kit's 32 KiB body, over the host's 16.
  const extra = Object.fromEntries(Array.from({ length: 15 }, (_, index) => [`extra${index}`, 'x']));
  await formPost(c, { code: post.code, state: post.state, ...extra });
  state = await c.state();
  assert.equal(state.flowError, 'Authentication.ExternalRejected', 'over the host form limits');
  assert.equal((await c.context()).pending?.kind, 'oidc', 'the flow stays');
  const done = await formPost(c, { code: post.code, state: post.state });
  assert.equal(done.status, 303);
  assert.isNotOk((await c.state()).flowError);
  assert.equal((await c.op('/login/oidc/complete')).body.state.status, 'authenticated');
  assert.deepEqual(
    c.exchanges.filter((line) => line.includes(externalCallback)),
    ['GET /auth/external/callback 401 Authentication.ExternalRejected', 'POST /auth/external/callback 401 Authentication.ExternalRejected', 'POST /auth/external/callback 302'],
  );
});

test.runIf(runtimeLogin)('a link and a reauthentication on the fixed callback report their own outcome and never a flowError; a product refusal reports rejected', async () => {
  const b = browser();
  await b.state();
  const login = await runtimeFlow(b, 'runtime-query');
  await b.send(b.bff.oidcCallback(), { url: login.query.href });
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');
  const records = async () => (await (await fetch(`${backend}/contract/test/oidc-records`)).json()) as { links: number; reauthentications: number };
  const before = await records();
  const read = async () => (await b.send(b.bff.getState, { url: `${publicOrigin}/api/state` })).json();

  for (const [operation, purpose, counter] of [['/oidc/runtime-query/link', 'link', 'links'], ['/oidc/runtime-query/reauth', 'reauthenticate', 'reauthentications']] as const) {
    const flow = await runtimeFlow(b, 'runtime-query', operation);
    const back = await b.send(b.bff.oidcCallback(), { url: flow.query.href });
    assert.equal(back.headers.get('location'), '/settings/security', 'the flow returns to its own page');
    const state = await read();
    assert.deepEqual(state.oidc, { provider: 'runtime-query', purpose, outcome: 'completed' }, purpose);
    assert.equal(state.status, 'authenticated');
    assert.notProperty(state, 'flowError');
    assert.equal((await records())[counter], before[counter] + 1, `the product recorded the ${purpose}`);

    assert.equal((await fetch(`${backend}/contract/test/refuse-next-oidc`, { method: 'POST' })).status, 204);
    const refused = await runtimeFlow(b, 'runtime-query', operation);
    await b.send(b.bff.oidcCallback(), { url: refused.query.href });
    const failed = await read();
    assert.equal(failed.oidc?.outcome, 'rejected', purpose);
    assert.equal(failed.oidc?.purpose, purpose);
    assert.ok(failed.oidc?.code);
    assert.notProperty(failed, 'flowError', 'a failed link or reauthentication never reaches the login page');
    assert.equal((await records())[counter], before[counter] + 1, 'nothing recorded for the refused one');
  }
});

// The test of a runtime provider (Tasselli 0.40) through the host's two routes of the guide: scripts/contract.mjs builds
// the host with them (CONTRACT_PROVIDER_TEST).
const testsProviders = process.env.CONTRACT_PROVIDER_TEST === '1';
const testResult = '__Host-tasselli.external.test';
const signedProfile = { failure: null, providerError: null, name: 'Ada Example', email: 'person@contract.test', methods: ['pwd', 'mfa'] };
const failedTest = (failure: string, providerError: string | null = null) => ({ failure, providerError, name: null, email: null, methods: [] });

// The load of the result page: the product's own read, a 404 when there is no result.
async function readTest(b: ReturnType<typeof browser>, provider: string) {
  return b.within(async (event, context) => {
    try {
      return (await b.bff.session.authenticatedUpstream(event, context, `/contract/external/${provider}/test`)).data;
    } catch (error) {
      if (error instanceof AppError && error.status === 404) return null;
      throw error;
    }
  });
}

// What a sign-in, a link or a reauthentication would have changed: the held credentials, the session, the person's list of
// sessions and what the product recorded.
async function administrator(b: ReturnType<typeof browser>) {
  const { cookies, bindingId, subject } = await b.context();
  const { status, identity } = await b.state();
  const sessions = (await listSessions(b)).body.value.sessions.map((session: { id: string }) => session.id);
  const records = await (await fetch(`${backend}/contract/test/oidc-records`)).json();
  return { credentials: Object.entries(cookies).filter(([name]) => name !== testResult), bindingId, subject, status, userId: identity.userId, session: identity.session.id, sessions, records };
}

test.runIf(testsProviders)('the test of a provider shows the name, the email and the methods it signed, enabled or not, and the administrator stays signed in as before', async () => {
  const b = browser();
  await b.signIn();
  const before = await administrator(b);
  for (const provider of ['runtime-post', 'runtime-disabled'] as const) {
    const flow = await runtimeFlow(b, provider, `/oidc/${provider}/test`);
    const back = provider === 'runtime-post' ? await formPost(b, { code: flow.code, state: flow.state }) : await b.send(b.bff.oidcCallback(), { url: flow.query.href });
    assert.deepEqual([back.status, back.headers.get('location')], [303, '/settings/sign-in']);
    const state = await b.state();
    assert.deepEqual(state.oidc, { provider, purpose: 'test', outcome: 'completed' });
    assert.notProperty(state, 'flowError');
    assert.deepEqual([await readTest(b, provider), await readTest(b, provider)], [signedProfile, signedProfile], 'a reload reads it again');
  }
  assert.isNull(await readTest(b, 'runtime-post'), 'the second test replaced the first one');
  assert.deepEqual(Object.keys((await b.context()).cookies).filter((name) => name.startsWith('__Host-tasselli.')), [testResult], 'the flows left nothing but the result');
  assert.deepEqual(await administrator(b), before);
  assert.notInclude(b.exchanges.join('\n'), '/oidc/complete');
  assert.ok(b.writes.every((name) => name === contextCookie || name === flowCookie), `the browser got only the context and flow cookies: ${b.writes.join(', ')}`);

  const person = browser();
  await person.state();
  const refused = await person.op('/oidc/runtime-disabled/begin');
  assert.equal(refused.body.source, 'backend', JSON.stringify(refused.body));
  assert.isUndefined((await person.context()).pending, 'a definition that passed its test and is not enabled signs nobody in');
  assert.equal((await person.op('/oidc/runtime-query/begin')).status, 200, 'the same definition, enabled, begins a sign-in');
});

test.runIf(testsProviders)('the test of a provider that fails says where: at once when it cannot begin, on the result page when the code is refused', async () => {
  const b = browser();
  await b.signIn();
  const before = await administrator(b);
  const flow = await runtimeFlow(b, 'runtime-disabled', '/oidc/runtime-disabled/test');
  const forged = new URL(flow.query);
  forged.searchParams.set('state', 'forged');
  await b.send(b.bff.oidcCallback(), { url: forged.href });
  let state = await b.state();
  assert.deepEqual(state.oidc, { provider: 'runtime-disabled', purpose: 'test', outcome: 'rejected', code: 'Authentication.ExternalRejected' });
  assert.notProperty(state, 'flowError');
  flow.query.searchParams.set('code', 'unknown');
  await b.send(b.bff.oidcCallback(), { url: flow.query.href });
  state = await b.state();
  assert.deepEqual(state.oidc, { provider: 'runtime-disabled', purpose: 'test', outcome: 'completed' }, 'the refused callback kept the flow, and a failed test has a result as well');
  assert.deepEqual(await readTest(b, 'runtime-disabled'), failedTest('Exchange', 'invalid_grant'));

  const begin = await b.op('/oidc/runtime-broken/test');
  assert.deepEqual([begin.status, begin.body.state, begin.body.value], [200, null, failedTest('Discovery')]);
  assert.include(b.exchanges, 'POST /contract/external/runtime-broken/test 422 ');
  const after = await b.context();
  assert.isUndefined(after.pending);
  assert.deepEqual(Object.keys(after.cookies).filter((name) => name.startsWith('__Host-tasselli.')), [], 'no flow, and the result of the test before is gone');
  assert.isNull(await readTest(b, 'runtime-broken'));
  assert.equal((await b.send(b.bff.navigate, { url: `${publicOrigin}/api/oidc/navigate` })).headers.get('location'), '/login/oidc', 'there is nowhere to go');
  assert.deepEqual(await administrator(b), before);
});

test.runIf(testsProviders)('a test and a link in one browser never mix: each reports its own outcome, by query and by form_post', async () => {
  const b = browser();
  await b.signIn();
  const { records } = await administrator(b);
  const back = (provider: string, flow: Awaited<ReturnType<typeof runtimeFlow>>) => (provider === 'runtime-post' ? formPost(b, { code: flow.code, state: flow.state }) : b.send(b.bff.oidcCallback(), { url: flow.query.href }));
  for (const provider of ['runtime-disabled', 'runtime-post'] as const) {
    const tested = await runtimeFlow(b, provider, `/oidc/${provider}/test`);
    const linked = await runtimeFlow(b, 'runtime-query', '/oidc/runtime-query/link');
    await back(provider, tested);
    assert.deepEqual((await b.state()).oidc, { provider: 'runtime-query', purpose: 'link', outcome: 'rejected', code: 'Authentication.ExternalRejected' }, `${provider}: the link is the flow in progress`);
    assert.isNull(await readTest(b, provider));

    await runtimeFlow(b, provider, `/oidc/${provider}/test`);
    await back('runtime-query', linked);
    assert.deepEqual((await b.state()).oidc, { provider, purpose: 'test', outcome: 'rejected', code: 'Authentication.ExternalRejected' }, `${provider}: the test is the flow in progress`);
    assert.isNull(await readTest(b, provider));
  }
  assert.deepEqual((await administrator(b)).records, records, 'nothing was linked');
});

// Realtime (Tasselli 0.32 and later): the gate admits the upgrade on the real session, the Node upstream code opens the
// hub handshake to the host's MapTasselliRealtime hub, and SignalR's JSON protocol runs over it. The test plays the
// server wrapper: it hands the gate a sink and relays nothing, it reads the frames itself.
const servesRealtime = major > 0 || minor >= 32;
const separator = '\u001e';

function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const mask = randomBytes(4);
  const length = payload.length < 126 ? Buffer.from([0x80 | payload.length]) : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]!));
  return Buffer.concat([Buffer.from([0x81]), length, mask, masked]);
}

// Server frames (unmasked): text payloads, and the close code when one arrives.
function frameReader() {
  let buffer = Buffer.alloc(0);
  const texts: string[] = [];
  let closed: number | undefined;
  return {
    push(chunk: Buffer) {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = buffer[0]! & 0x0f;
        let length = buffer[1]! & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          offset = 4;
        } else if (length === 127) {
          if (buffer.length < 10) return;
          length = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + length) return;
        const payload = buffer.subarray(offset, offset + length);
        buffer = buffer.subarray(offset + length);
        if (opcode === 1) texts.push(...payload.toString().split(separator).filter(Boolean));
        if (opcode === 8) closed = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      }
    },
    texts,
    closed: () => closed,
  };
}

async function openHub(b: ReturnType<typeof browser>) {
  const realtime = createRealtime(b.bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] });
  let upstream: { socket: import('node:net').Socket; head: Buffer } | undefined;
  let admitted: RealtimeAdmission | undefined;
  const ended: string[] = [];
  const sink = {
    version: realtimeSinkVersion,
    kind: 'upgrade' as const,
    async connect(admission: RealtimeAdmission) {
      admitted = admission;
      // The gate names the configured origin; the host listens on the loopback address behind it.
      const answer = await openUpstreamSocket({ url: backend + new URL(admission.url).pathname, headers: admission.headers, timeoutMs: admission.handshakeTimeoutMs });
      if ('socket' in answer) {
        upstream = answer;
        admission.opened((cause) => {
          ended.push(cause);
          answer.socket.destroy();
        });
      }
      return { status: answer.status };
    },
  };
  const event = requestEvent({
    url: `${publicOrigin}/realtime/notices`,
    headers: { upgrade: 'websocket', 'sec-websocket-key': randomBytes(16).toString('base64'), 'sec-websocket-version': '13', origin: publicOrigin, 'user-agent': 'Contract/1.0' },
    cookies: b.id() ? { [contextCookie]: b.id()! } : {},
    platform: { req: { [realtimeSinkKey]: sink } } as never,
  });
  const response = await realtime.handle({ event, resolve: async () => new Response('resolved') });
  const reader = frameReader();
  let socketClosed = false;
  upstream?.socket.on('close', () => (socketClosed = true));
  upstream?.socket.on('data', (chunk: Buffer) => reader.push(chunk));
  if (upstream?.head.length) reader.push(upstream.head);
  const until = async (check: () => boolean, ms = 5_000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
    return check();
  };
  return {
    realtime,
    response,
    admission: () => admitted,
    ended,
    reader,
    until,
    send: (message: unknown) => upstream!.socket.write(clientFrame(JSON.stringify(message) + separator)),
    handshake: async () => {
      upstream!.socket.write(clientFrame(`{"protocol":"json","version":1}${separator}`));
      assert.ok(await until(() => reader.texts.includes('{}')), 'the hub answered the handshake');
    },
    message: (match: (value: any) => boolean) => reader.texts.map((text) => JSON.parse(text)).find(match),
    close: () => upstream?.socket.destroy(),
    /** The hub ended the connection: a close frame, or the socket closed. */
    hubEnded: () => socketClosed || reader.closed() !== undefined,
  };
}

test.runIf(servesRealtime)('realtime: the gate opens the hub handshake on the sealed session; invoke, publish and hub errors pass', async () => {
  const b = browser();
  await b.signIn();
  const hub = await openHub(b);
  assert.equal(hub.response.status, 204, await hub.response.clone().text());
  assert.equal(hub.admission()!.headers.Origin, publicOrigin);
  await hub.handshake();
  hub.send({ type: 1, invocationId: '1', target: 'Echo', arguments: ['hi'] });
  assert.ok(await hub.until(() => !!hub.message((value) => value.invocationId === '1')));
  assert.equal(hub.message((value) => value.invocationId === '1').result, 'echo:hi');
  assert.equal((await fetch(`${backend}/contract/test/realtime/publish`, { method: 'POST' })).status, 204);
  assert.ok(await hub.until(() => !!hub.message((value) => value.target === 'changed')));
  assert.deepEqual(hub.message((value) => value.target === 'changed').arguments, [{ eventId: 'contract-1', type: 'contract.changed', revision: 1 }]);
  hub.send({ type: 1, invocationId: '2', target: 'Fail', arguments: [] });
  hub.send({ type: 1, invocationId: '3', target: 'Crash', arguments: [] });
  assert.ok(await hub.until(() => !!hub.message((value) => value.invocationId === '3')));
  assert.include(hub.message((value) => value.invocationId === '2').error, 'Contract.HubFailed', 'a HubException message reaches the client');
  assert.notInclude(hub.message((value) => value.invocationId === '3').error, 'db.internal', 'an internal error shows the generic message only');
  assert.notInclude(hub.reader.texts.join(''), new URL(backend).host, 'the backend address appears in no frame');

  // A sign-out through the BFF ends the browser's connection at once.
  await b.op('/session/sign-out');
  assert.deepEqual(hub.ended, ['signOut']);
});

test.runIf(servesRealtime)('realtime: a session revoked on the backend is refused at the hub handshake and by a verified prepare', async () => {
  const b = browser();
  await b.signIn();
  const other = browser();
  await other.signIn();
  const revoked = await other.op('/session/revoke-others');
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));

  // The access cookie still has time left, so the gate admits; the host refuses the revoked session.
  const hub = await openHub(b);
  assert.equal(hub.response.status, 401);
  assert.equal((await hub.response.json()).code, 'Bff.SessionExpired');

  const prepare = createRealtime(b.bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] }).prepare;
  const answer = await b.send(prepare as never, {
    method: 'POST',
    url: `${publicOrigin}/api/realtime/prepare`,
    headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': b.csrf()! },
    body: JSON.stringify({ verify: true }),
  });
  assert.equal(answer.status, 401);
  assert.equal((await answer.json()).code, 'Bff.SessionExpired');
});

// Tasselli 0.32's immediate close: every session-ending path closes the open hub connections of the sessions it ended
// within a second, and the next verified prepare answers 401, so the client helper stops after one request.
const verifiedPrepare = async (b: ReturnType<typeof browser>) => {
  const prepare = createRealtime(b.bff, { hubs: [{ name: 'notices', path: '/hubs/notices' }] }).prepare;
  const answer = await b.send(prepare as never, {
    method: 'POST',
    url: `${publicOrigin}/api/realtime/prepare`,
    headers: { origin: publicOrigin, 'content-type': 'application/json', 'x-app-csrf': b.csrf()! },
    body: JSON.stringify({ verify: true }),
  });
  return { status: answer.status, code: ((await answer.json()) as { code?: string }).code };
};

async function connected(b: ReturnType<typeof browser>) {
  const hub = await openHub(b);
  assert.equal(hub.response.status, 204, await hub.response.clone().text());
  await hub.handshake();
  return hub;
}

async function closesWithinOneSecond(hub: Awaited<ReturnType<typeof openHub>>, path: string) {
  const started = Date.now();
  assert.ok(await hub.until(() => hub.hubEnded(), 1_000), `${path}: the hub connection closed within one second`);
  return Date.now() - started;
}

test.runIf(servesRealtime)('realtime: a revoke by id from another browser closes the open hub connection at once', async () => {
  const b = browser();
  await b.signIn();
  const hub = await connected(b);
  const sessionId = (await b.state()).identity.session.id as string;
  const other = browser();
  await other.signIn();
  assert.equal((await other.op('/session/revoke', { sessionId })).status, 200);
  await closesWithinOneSecond(hub, 'revoke by id');
  assert.deepEqual(await verifiedPrepare(b), { status: 401, code: 'Bff.SessionExpired' });
});

test.runIf(servesRealtime)('realtime: revoke-others closes the other sessions\' hub connections and keeps the caller\'s', async () => {
  const b = browser();
  await b.signIn();
  const hub = await connected(b);
  const other = browser();
  await other.signIn();
  const own = await connected(other);
  assert.equal((await other.op('/session/revoke-others')).status, 200);
  await closesWithinOneSecond(hub, 'revoke-others');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.isFalse(own.hubEnded(), 'the caller keeps its connection');
  own.send({ type: 1, invocationId: '9', target: 'Echo', arguments: ['still'] });
  assert.ok(await own.until(() => !!own.message((value) => value.invocationId === '9')));
  own.close();
  assert.deepEqual(await verifiedPrepare(b), { status: 401, code: 'Bff.SessionExpired' });
});

test.runIf(servesRealtime)('realtime: a password reset (RevokeAll) closes the person\'s hub connections at once', async () => {
  const b = browser();
  assert.equal((await b.op('/login/password', { login: resetLogin, password: resetPassword })).status, 200);
  const hub = await connected(b);
  const token = await requestReset();
  const chosen = `realtime-${randomBytes(12).toString('base64url')}`;
  const done = await browser().op('/password-reset/complete', { token, newPassword: chosen });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  resetPassword = chosen;
  await closesWithinOneSecond(hub, 'password reset');
  assert.deepEqual(await verifiedPrepare(b), { status: 401, code: 'Bff.SessionExpired' });
});

test.runIf(servesRealtime)('realtime: an admin factor reset closes the person\'s hub connections at once', async () => {
  const b = browser();
  const tabs = 'tabs@contract.test';
  assert.equal((await b.op('/login/password', { login: tabs, password })).status, 200);
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, JSON.stringify(begun.body));
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(begun.body.value.sharedSecret, await hostNow()) });
  assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  const hub = await connected(b);
  const reset = await fetch(`${backend}/contract/test/realtime/reset-factors/${tabs}`, { method: 'POST' });
  assert.deepEqual(await reset.json(), { applied: true });
  await closesWithinOneSecond(hub, 'admin factor reset');
  assert.deepEqual(await verifiedPrepare(b), { status: 401, code: 'Bff.SessionExpired' });
});

test.runIf(servesRealtime)('realtime: a subject invalidation closes the person\'s hub connections at once', async () => {
  const b = browser();
  await b.signIn();
  const hub = await connected(b);
  assert.equal((await fetch(`${backend}/contract/test/realtime/invalidate/${login}`, { method: 'POST' })).status, 204);
  await closesWithinOneSecond(hub, 'subject invalidation');
  assert.deepEqual(await verifiedPrepare(b), { status: 401, code: 'Bff.SessionExpired' });
});

// A provider's native SDK (oidcNative): the host maps the two routes of the ceremonies guide over Tasselli's bridge.
async function nativeToken(nonce: string): Promise<string> {
  const answer = await fetch(`${backend}/contract/test/idp/native`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce }) });
  assert.equal(answer.status, 200);
  return ((await answer.json()) as { idToken: string }).idToken;
}

async function beginNative(b: ReturnType<typeof browser>): Promise<{ nonce: string; challengeId: string }> {
  const begin = await b.op('/oidc/stub/native/begin');
  assert.equal(begin.status, 200, JSON.stringify(begin.body));
  assert.hasAllKeys(begin.body.value, ['nonce', 'expiresAt']);
  const { challengeId } = JSON.parse(b.answers.findLast(({ path }) => path === '/contract/oidc/native/begin')!.text) as { challengeId: string };
  assert.match(challengeId, /^[A-Za-z0-9_-]{43}$/);
  assert.notInclude(JSON.stringify(begin.body), challengeId, 'the page never gets the challenge id');
  return { nonce: begin.body.value.nonce, challengeId };
}

const nativeComplete = '/contract/oidc/native/complete';
// The completion straight to the host in the browser's own context, past the rules of the BFF.
const pastTheBff = (b: ReturnType<typeof browser>, body: object) => failure(b.within((event, context) => b.bff.session.upstream(event, context, nativeComplete, { method: 'POST', body })));

test('a sign-in with a native sdk runs through the begin, the ID token, the completion and the finish, and a replay is refused', async () => {
  const b = browser();
  const { nonce, challengeId } = await beginNative(b);
  const idToken = await nativeToken(nonce);
  const complete = await b.op('/oidc/stub/native/complete', { nonce, idToken });
  const completeId = b.lastRequestId();
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal((await b.state()).status, 'anonymous', 'nobody is signed in before the finish');

  const sent = () => b.exchanges.filter((line) => line.includes(nativeComplete));
  const again = await b.op('/oidc/stub/native/complete', { nonce, idToken }, { requestId: completeId });
  assert.equal(again.status, 200, 'the same request id is answered from the receipt');
  const fresh = await b.op('/oidc/stub/native/complete', { nonce, idToken });
  assert.deepEqual([fresh.status, fresh.body.code], [409, 'Bff.ChallengeExpired']);
  assert.deepEqual(sent(), [`POST ${nativeComplete} 204`], 'neither replay reached the host');
  const replayed = await pastTheBff(b, { challengeId, nonce, idToken });
  assert.deepEqual([replayed.status, replayed.code, replayed.source], [400, 'Authentication.ExternalRejected', 'backend'], 'the host spent the challenge too');

  const finish = await b.op('/login/oidc/complete');
  assert.equal(finish.status, 200, JSON.stringify(finish.body));
  assert.equal(finish.body.state.status, 'authenticated');
  assert.equal(finish.body.state.identity.userId, '0b7e6f2a-3c41-4d5e-9f60-1a2b3c4d5e6f');
  assert.isUndefined((await b.context()).pending);
  assert.ok(b.writes.every((name) => name === contextCookie || name === flowCookie), `the browser got only the context and flow cookies: ${b.writes.join(', ')}`);
});

for (const wrong of ['the ID token', 'the page'] as const) {
  test(`a native sign-in with another nonce in ${wrong} is refused by the real host with a 4xx, and the challenge is spent`, async () => {
    const b = browser();
    const { nonce } = await beginNative(b);
    const other = randomBytes(32).toString('base64url');
    const body = wrong === 'the page' ? { nonce: other, idToken: await nativeToken(other) } : { nonce, idToken: await nativeToken(other) };
    const refused = await b.op('/oidc/stub/native/complete', body);
    assert.deepEqual([refused.status, refused.body.code, refused.body.source], [400, 'Authentication.ExternalRejected', 'backend']);
    assert.equal(b.exchanges.at(-1), `POST ${nativeComplete} 400 Authentication.ExternalRejected`);
    const repeated = await b.op('/oidc/stub/native/complete', body, { requestId: b.lastRequestId() });
    assert.deepEqual([repeated.status, repeated.body.code], [409, 'Bff.ChallengeExpired']);
    const right = await b.op('/oidc/stub/native/complete', { nonce, idToken: await nativeToken(nonce) });
    assert.deepEqual([right.status, right.body.code], [409, 'Bff.ChallengeExpired'], 'begin again');
    assert.equal(b.exchanges.filter((line) => line.includes(nativeComplete)).length, 1);
    assert.equal((await b.state()).status, 'anonymous');
  });
}

test('a native completion whose answer was lost is not sent again, and a new begin signs in', async () => {
  const b = browser();
  const { nonce } = await beginNative(b);
  const body = { nonce, idToken: await nativeToken(nonce) };
  b.dropAnswerOf(nativeComplete);
  const lost = await b.op('/oidc/stub/native/complete', body);
  assert.isAtLeast(lost.status, 500);
  const repeated = await b.op('/oidc/stub/native/complete', body, { requestId: b.lastRequestId() });
  assert.deepEqual([repeated.status, repeated.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.equal(b.exchanges.filter((line) => line.includes(nativeComplete)).length, 1);
  const second = await beginNative(b);
  const complete = await b.op('/oidc/stub/native/complete', { nonce: second.nonce, idToken: await nativeToken(second.nonce) });
  assert.equal(complete.status, 200, JSON.stringify(complete.body));
  assert.equal((await b.op('/login/oidc/complete')).body.state.status, 'authenticated');
});

test('a native completion belongs to the browser that began it, at the BFF and at the real host', async () => {
  const b = browser();
  const { nonce, challengeId } = await beginNative(b);
  const idToken = await nativeToken(nonce);
  const thief = browser();
  await thief.state();
  const refused = await thief.op('/oidc/stub/native/complete', { nonce, idToken });
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ChallengeExpired']);
  await beginNative(thief);
  const direct = await pastTheBff(thief, { challengeId, nonce, idToken });
  assert.deepEqual([direct.status, direct.code], [400, 'Authentication.ExternalRejected'], 'the client binding is another one');
  const own = await b.op('/oidc/stub/native/complete', { nonce, idToken });
  assert.equal(own.status, 200, JSON.stringify(own.body));
});

test('a validation error of the real host names its fields where the route asks for them, and never its text', async () => {
  const b = browser();
  await b.signIn();
  const name = `canary-${'x'.repeat(40)}`;
  const listed = [{ field: 'name', code: 'Customer.NameTooLong', max: 40 }, { field: 'lines[0].postalCode', code: 'Customer.PostalCodeRequired' }];
  const route = async (path: string, body: object) => {
    const answer = errorResponse(await failure(b.within((event, context) => b.bff.session.authenticatedUpstream(event, context, path, { method: 'POST', body }))), requestEvent());
    return { status: answer.status, body: await answer.json() };
  };
  for (const single of [false, true]) {
    const [code, fields] = single ? ['Customer.NameTooLong', listed.slice(0, 1)] : ['Validation.General', listed];
    for (const named of [await b.op('/customers/add', { name, single }), await route('/contract/customers/route', { name, single })]) {
      assert.deepEqual([named.status, named.body.code, named.body.fields], [422, code, fields]);
      assert.notInclude(JSON.stringify(named.body), 'canary');
    }
    for (const plain of [await b.op('/customers/plain', { name, single }), await route('/contract/customers/route-plain', { name, single })]) {
      assert.deepEqual([plain.status, plain.body.code], [422, code]);
      assert.notProperty(plain.body, 'fields');
      assert.notInclude(JSON.stringify(plain.body), 'canary');
    }
  }
  assert.include(b.answers.at(-1)!.text, 'canary', 'the host did write the text');
});

// A private hop over plain HTTP (forwardPublicOrigin): the session routes under two prefixes, with CreateForwardedHeadersOptions as in
// the transport guide. One trusts the loopback address the test connects from, the other only 10.0.0.5.
test('the host sees the public scheme and host only from the address it trusts, and refuses a session over plain http', async () => {
  const seen = async (hop: 'trusted' | 'untrusted', forwardPublicOrigin?: true) => {
    const transport = createTransport({
      config: defineBffConfig(() => ({ publicOrigin, backendOrigin: backend, backendBinding: 'BACKEND', ...(forwardPublicOrigin ? { forwardPublicOrigin } : {}), bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }), { sealedContext: true }),
      bindings: () => ({ BACKEND: { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) } }),
      routes: [{ method: 'GET', path: /^\/contract\/hop\/[a-z]+\/(?:address|auth\/session\/browser\/context)$/ }],
    });
    // The browser's own headers count for nothing.
    const event = () => requestEvent({ headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'elsewhere.example' } });
    const { data } = await transport.upstream(event(), `/contract/hop/${hop}/address`);
    const session = await transport.upstream(event(), `/contract/hop/${hop}/auth/session/browser/context`).then(({ status }) => status, (error: AppError) => `${error.status} ${error.code}`);
    return { ...(data as { scheme: string; host: string }), session };
  };
  const plain = { scheme: 'http', host: new URL(backend).host, session: '403 Authentication.ClientRejected' };
  assert.deepEqual(await seen('trusted', true), { scheme: 'https', host: new URL(publicOrigin).host, session: 200 });
  assert.deepEqual(await seen('trusted'), plain, 'without the setting nothing is sent');
  assert.deepEqual(await seen('untrusted', true), plain);

  // A caller from an address that is not trusted sets nothing, with the BFF secret or without it.
  const forged = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': new URL(publicOrigin).host };
  for (const headers of [forged, { ...forged, 'X-Bff-Secret': bffSecret }]) {
    const direct = await fetch(`${backend}/contract/hop/untrusted/address`, { headers });
    assert.deepEqual(await direct.json(), { scheme: plain.scheme, host: plain.host });
  }
});

test('decoy hits the BFF forwards reach the host honeypot under the platform address, and a forged address does not', async () => {
  const signals = async () => (await (await fetch(`${backend}/contract/test/honeypot-signals`)).json()) as { rule: string; source: string | null }[];
  const before = (await signals()).length;
  const waited: Promise<unknown>[] = [];
  const honeypot = createHoneypotHandle({ config, send: () => ({ origin: backend, fetch: (input, init) => fetch(input, init) }), paths: ['/.env', '/wp-admin*'], waitUntil: (promise) => void waited.push(promise) });
  for (const path of ['/.env', '/WP-Admin/install.php', '/.env/']) {
    const event = requestEvent({ url: `${publicOrigin}${path}`, clientAddress: '192.0.2.77', headers: { 'x-forwarded-for': '192.0.2.200' } });
    const answer = await honeypot({ event, resolve: async () => new Response(null, { status: 404 }) });
    assert.equal(answer.status, 404);
  }
  await Promise.all(waited);
  const recorded = (await signals()).slice(before);
  assert.deepEqual(recorded.map(({ rule, source }) => ({ rule, source })), [{ rule: 'honeypot.hits', source: 'ip:192.0.2.77' }], JSON.stringify(recorded));

  // Without the BFF secret the host keeps the socket peer: a client cannot name the address it is counted under.
  // These hits cross the threshold for the loopback source and spend its network login budget: keep this test last.
  for (let hit = 0; hit < 3; hit++) {
    await fetch(`${backend}/.env`, { headers: { 'X-Bff-Client-IP': '192.0.2.88', 'X-Bff-Secret': 'not-the-secret' } });
  }
  assert.notInclude((await signals()).map((signal) => signal.source), 'ip:192.0.2.88');
});
