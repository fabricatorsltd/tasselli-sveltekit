// The UI's ceremony operations against the real BFF handlers (`createBff`), reached by the real presentation client
// through an in-memory browser. What the components read from an answer (`value.publicKey`, `value.codes`,
// `value.sharedSecret`, the state after a login) is asserted on the BFF's own answers, so a wrong member name here
// is a failing test, not a screen that silently shows nothing. The backend is a fake that answers Tasselli 0.29.0
// shapes (`/testing`), as the contract test's real host does.
import { createBff } from '@tasselli/sveltekit-bff';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import {
  fakeSend,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliGrantCookies,
  tasselliLoginSecondFactor,
  tasselliLoginSignedIn,
  tasselliSessionContext,
  tasselliSessionGrant,
  tasselliSessionResponse,
  tasselliSuccessResponse,
  memoryContextStore,
  requestEvent,
} from '@tasselli/sveltekit-bff/testing';
import { createClient } from '@tasselli/sveltekit-presentation/client';
import type { RequestHandler } from '@sveltejs/kit';
import { afterEach, assert, describe, test } from 'vitest';
import type { CeremonyClient } from './ceremony.js';
import { createPasskey, getPasskey } from './passkeys.js';
import { approvalOperations, beginApproval, beginTotp, completeTotp, verifyWithPassword, verifyWithPasskey } from './stepup.js';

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

const in5 = () => new Date(Date.now() + 300_000).toISOString();
const grant = (value: unknown) => {
  const headers = new Headers();
  for (const line of tasselliGrantCookies({ client: 'binding-2' })) headers.append('set-cookie', line);
  return tasselliSuccessResponse(value, { headers });
};

interface Backend {
  /** `"METHOD /auth/identity/..."` to an answer; a function sees the request body. */
  [route: string]: Response | ((body: any) => Response | Promise<Response>);
}

function browser(backend: Backend, state = () => tasselliAuthenticationState()) {
  const upstream: string[] = [];
  const bodies: Record<string, any[]> = {};
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}`;
    upstream.push(route);
    if (url.pathname === '/auth/session/browser/context') {
      return tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [tasselliCookie('__Host-tasselli-client', 'binding-1')] });
    }
    if (url.pathname === '/auth/identity/state') return tasselliSuccessResponse(state());
    let body: unknown;
    try {
      body = JSON.parse(await request.text());
    } catch {
      body = undefined;
    }
    (bodies[route] ??= []).push(body);
    const answer = backend[route];
    if (!answer) throw new Error(`the backend has no answer for ${route}`);
    return typeof answer === 'function' ? answer(body) : answer.clone();
  });
  const bff = createBff({ config, store: memoryContextStore(), send: fake.send, routes: [] });
  const jar = new Map<string, string>();
  const seen: string[] = [];
  const fetchBff = (async (input: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const path = new URL(input, 'https://app.example').pathname;
    const headers = { ...(init.headers as Record<string, string>), ...(method === 'GET' ? {} : { origin: 'https://app.example' }) };
    const event = requestEvent({ url: `https://app.example${input}`, method, headers, body: init.body as string | undefined, cookies: Object.fromEntries(jar) });
    const operation = path.replace(/^\/api/, '');
    const handler: RequestHandler = path === '/api/state' ? bff.getState : path === '/api/cancel' ? bff.cancel : bff.operation(operation);
    const response = await handler(event);
    for (const write of event.cookieWrites) {
      if (write.value === undefined) jar.delete(write.name);
      else jar.set(write.name, write.value);
    }
    seen.push(await response.clone().text());
    return response;
  }) as unknown as typeof fetch;
  // The presentation client satisfies the UI's structural client type.
  const client: CeremonyClient = createClient({ fetch: fetchBff });
  return { client, upstream, bodies, seen };
}

const signIn = { 'POST /auth/identity/login/browser/password': grant(tasselliLoginSignedIn({ csrfToken: 'csrf-2' })) };
const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, PublicKeyCredential: globals.PublicKeyCredential, navigator: globals.navigator };

function webauthn(credential: unknown) {
  const seen: unknown[] = [];
  globals.PublicKeyCredential = class {};
  globals.window = { isSecureContext: true, PublicKeyCredential: globals.PublicKeyCredential };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { credentials: { get: async (input: unknown) => (seen.push(input), credential), create: async (input: unknown) => (seen.push(input), credential) } } });
  return seen;
}

afterEach(() => {
  globals.window = saved.window;
  globals.PublicKeyCredential = saved.PublicKeyCredential;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: saved.navigator });
});

describe('step-up', () => {
  test('the password reauthentication holds the proof: the browser sees no proof', async () => {
    const { client, seen, bodies } = browser({ ...signIn, 'POST /auth/identity/reauthentication/password': tasselliSuccessResponse({ proof: 'proof-secret-1', assurance: 'primary', expiresAt: in5() }) });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    await verifyWithPassword(client, 'pw');
    assert.deepEqual(bodies['POST /auth/identity/reauthentication/password'], [{ password: 'pw' }]);
    assert.notInclude(seen.join('\n'), 'proof-secret-1');
  });

  test('the authenticator step-up starts and completes through two operations', async () => {
    const { client, seen } = browser({
      ...signIn,
      'POST /auth/identity/step-up/totp': tasselliSuccessResponse({ challengeId: 'ch-9', expiresAt: in5() }),
      'POST /auth/identity/step-up/totp/complete': tasselliSuccessResponse({ proof: 'proof-secret-2', assurance: 'multiFactor', expiresAt: in5() }),
    });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    await beginTotp(client);
    await completeTotp(client, '123456');
    assert.notInclude(seen.join('\n'), 'proof-secret-2');
  });

  test('the passkey step-up hands the browser the options and sends the credential object', async () => {
    const options = { challenge: 'AQID', rpId: 'app.example', allowCredentials: [{ type: 'public-key', id: 'BAUG' }] };
    const asked = webauthn({ toJSON: () => ({ id: 'cred', type: 'public-key', response: { clientDataJSON: 'x' } }) });
    const { client, bodies } = browser({
      ...signIn,
      'POST /auth/identity/step-up/passkey': tasselliSuccessResponse({ challengeId: 'ch-1', publicKey: options, expiresAt: in5() }),
      'POST /auth/identity/step-up/passkey/complete': tasselliSuccessResponse({ proof: 'proof-secret-3', assurance: 'multiFactor', expiresAt: in5() }),
    });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    await verifyWithPasskey(client);
    const request = asked[0] as { publicKey: { challenge: ArrayBuffer; rpId: string } };
    assert.deepEqual([...new Uint8Array(request.publicKey.challenge)], [1, 2, 3]);
    assert.equal(request.publicKey.rpId, 'app.example');
    const sent = bodies['POST /auth/identity/step-up/passkey/complete']![0];
    assert.deepEqual(sent.credential, { id: 'cred', type: 'public-key', response: { clientDataJSON: 'x' }, clientExtensionResults: {} });
    assert.equal(sent.challengeId, 'ch-1', 'the BFF adds the challenge it holds');
  });
});

describe('approval in the app', () => {
  const approvalId = 'A'.repeat(43);
  const begun = () => tasselliSuccessResponse({ approvalId, link: `https://phone.example/approve#${approvalId}`, number: '42', expiresAt: new Date(Date.now() + 120_000).toISOString(), retryAfterSeconds: 2 });
  const answers = (last: () => Response) => {
    let polls = 0;
    return () => (++polls === 1 ? tasselliSuccessResponse({ status: 'opened', retryAfterSeconds: 2 }, { status: 202 }) : last());
  };

  test('a sign-in reads the code and each poll, and ends signed in', async () => {
    const path = '/auth/identity/login/browser/second-factor/device-key-approval';
    const { client, bodies } = browser({
      'POST /auth/identity/login/browser/password': tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: ['deviceKeyApproval'] })),
      [`POST ${path}`]: begun,
      [`POST ${path}/complete`]: answers(() => grant(tasselliLoginSignedIn({ csrfToken: 'csrf-2' }))),
    });
    assert.deepEqual((await client.operation('/login/password', { login: 'ada', password: 'pw' })).state, { ...(await client.state()) });
    const code = await beginApproval(client, approvalOperations.signIn);
    assert.deepEqual([code.approvalId, code.number, code.link.endsWith(`#${approvalId}`)], [approvalId, '42', true]);
    const poll = () => client.operation(`${approvalOperations.signIn}/complete`, { approvalId });
    assert.deepEqual(await poll(), { state: null, value: { status: 'opened', retryAfterSeconds: 2 } });
    assert.strictEqual((await poll()).state?.status, 'authenticated');
    const sent = bodies[`POST ${path}/complete`]!;
    assert.strictEqual(sent[0].requestId, sent[1].requestId);
  });

  test('a step-up ends with a proof the browser never sees', async () => {
    const path = '/auth/identity/step-up/device-key-approval';
    const { client, seen, bodies } = browser({ ...signIn, [`POST ${path}`]: begun, [`POST ${path}/complete`]: answers(() => tasselliSuccessResponse({ proof: 'proof-secret-3', assurance: 'multiFactor', expiresAt: in5() })) });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    await beginApproval(client, approvalOperations.stepUp, { purpose: 'accountChange' });
    assert.deepEqual(bodies[`POST ${path}`], [{ purpose: 'accountChange' }]);
    const poll = () => client.operation<{ status?: string }>(`${approvalOperations.stepUp}/complete`, { approvalId });
    assert.strictEqual((await poll()).value?.status, 'opened');
    assert.isUndefined((await poll()).value?.status, 'no waiting status: approved');
    assert.notInclude(seen.join('\n'), 'proof-secret-3');
  });
});

describe('sign-in', () => {
  test('a password login that needs a second factor answers the state the screen reads, without the continuation', async () => {
    const { client, seen, bodies } = browser({
      'POST /auth/identity/login/browser/password': tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-secret', methods: ['totp', 'recovery'] })),
      'POST /auth/identity/login/browser/second-factor/totp': grant(tasselliLoginSignedIn({ csrfToken: 'csrf-2' })),
    });
    const first = await client.operation('/login/password', { login: 'ada', password: 'pw' });
    assert.equal(first.state?.status, 'second-factor-required');
    if (first.state?.status !== 'second-factor-required') return;
    assert.deepEqual(first.state.methods, ['totp', 'recovery']);
    assert.isNumber(first.state.expiresAt, 'epoch milliseconds, as the screen counts it down');
    assert.notInclude(seen.join('\n'), 'cont-secret');
    const second = await client.operation('/login/second-factor/totp', { code: '123456' });
    assert.equal(second.state?.status, 'authenticated');
    assert.equal(bodies['POST /auth/identity/login/browser/second-factor/totp']![0].continuation, 'cont-secret');
  });

  test('a passkey login (usernameless) answers value.publicKey and completes with the credential', async () => {
    const { client, bodies } = browser({
      'POST /auth/identity/passkey-login/browser/begin': tasselliSuccessResponse({ challengeId: 'ch-5', publicKey: { challenge: 'AQ' }, expiresAt: in5() }),
      'POST /auth/identity/passkey-login/browser/complete': grant(tasselliSessionGrant({ csrfToken: 'csrf-2' })),
    });
    const begin = await client.operation<{ publicKey: unknown; expiresAt: string }>('/login/passkey');
    assert.equal(begin.state, null);
    assert.deepEqual(begin.value?.publicKey, { challenge: 'AQ' });
    const done = await client.operation('/login/passkey/complete', { credential: { id: 'c' } });
    assert.equal(done.state?.status, 'authenticated');
    assert.deepEqual(bodies['POST /auth/identity/passkey-login/browser/complete']![0].credential, { id: 'c' });
  });

  test('the email link request and the password reset take the login and answer a state, never an account hint', async () => {
    const { client, bodies } = browser({
      'POST /auth/identity/login/browser/email-link': tasselliSuccessResponse(null),
      'POST /auth/identity/password-reset/browser/request': tasselliSuccessResponse(null),
      'POST /auth/identity/password-reset/browser/complete': tasselliSuccessResponse(null),
      'GET /auth/identity/password-policy': tasselliSuccessResponse({ minimumLength: 12, maximumLength: 128, minimumLengthWithSecondFactor: 8 }),
    });
    await client.operation('/login/email-link', { login: 'ada@example.com' });
    await client.operation('/password-reset/request', { login: 'ada@example.com' });
    // A Tasselli link token in its canonical spelling: the BFF refuses any other shape before the backend.
    const token = `${'s'.repeat(21)}g.${'t'.repeat(42)}w`;
    await client.operation('/password-reset/complete', { token, newPassword: 'a long phrase here' });
    assert.deepEqual(bodies['POST /auth/identity/login/browser/email-link']![0].login, 'ada@example.com');
    assert.deepEqual(bodies['POST /auth/identity/password-reset/browser/complete']![0], { token, newPassword: 'a long phrase here' });
    const policy = await client.get<{ state: unknown; value: { minimumLength: number; maximumLength: number } }>('/api/password-policy');
    assert.deepEqual([policy.value.minimumLength, policy.value.maximumLength], [12, 128]);
  });
});

describe('security', () => {
  const identityState = () => tasselliAuthenticationState({ factors: { password: true, totp: true, passkeys: 1, recoveryCodes: false } });

  test('the factor list is a GET under apiBase answering the array in value', async () => {
    const list = [{ id: 'f-1', name: 'Phone', method: 'totp', createdAt: in5() }];
    const { client } = browser({ ...signIn, 'GET /auth/identity/factors': tasselliSuccessResponse(list) }, identityState);
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    const answer = await client.get<{ value: typeof list }>('/api/factors');
    assert.deepEqual(answer.value, list);
  });

  test('a TOTP enrollment delivers the key once, then completes', async () => {
    const enrollment = { challengeId: 'ch-1', sharedSecret: 'JBSWY3DPEHPK3PXP', provisioningUri: 'otpauth://totp/x', expiresAt: in5() };
    const { client, seen } = browser({
      ...signIn,
      'POST /auth/identity/factors/totp/enrollment': tasselliSuccessResponse(enrollment),
      'POST /auth/identity/factors/totp/enrollment/complete': tasselliSuccessResponse({ signInAgainForMfa: true }),
    });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    const begin = await client.operation<{ sharedSecret: string; provisioningUri: string; expiresAt: string }>('/factors/totp/enrollment', { name: 'Phone' });
    assert.deepEqual([begin.value?.sharedSecret, begin.value?.provisioningUri], ['JBSWY3DPEHPK3PXP', 'otpauth://totp/x']);
    assert.notInclude(JSON.stringify(begin.value), 'ch-1');
    const done = await client.operation<{ signInAgainForMfa: boolean }>('/factors/totp/enrollment/complete', { code: '123456' });
    assert.equal(done.value?.signInAgainForMfa, true);
    assert.equal(seen.join('\n').split('JBSWY3DPEHPK3PXP').length - 1, 1, 'the key crossed the wire once');
  });

  test('a passkey enrollment hands the options over and takes the credential with its name', async () => {
    const created = webauthn({ toJSON: () => ({ id: 'new', type: 'public-key', response: { attestationObject: 'a', clientDataJSON: 'b' } }) });
    const { client, bodies } = browser({
      ...signIn,
      'POST /auth/identity/factors/passkeys/enrollment': tasselliSuccessResponse({ challengeId: 'ch-2', publicKey: { challenge: 'AQ', user: { id: 'AQ', name: 'ada', displayName: 'Ada' } }, expiresAt: in5() }),
      'POST /auth/identity/factors/passkeys/enrollment/complete': tasselliSuccessResponse({ signInAgainForMfa: false }),
    });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    const begin = await client.operation<{ publicKey: unknown }>('/factors/passkeys/enrollment');
    const credential = await createPasskey(begin.value?.publicKey);
    assert.equal(created.length, 1);
    await client.operation('/factors/passkeys/enrollment/complete', { credential, name: 'Laptop' });
    const sent = bodies['POST /auth/identity/factors/passkeys/enrollment/complete']![0];
    assert.deepEqual([sent.name, sent.credential.id], ['Laptop', 'new']);
  });

  test('cancelling an enrollment drops the challenge and keeps the person signed in', async () => {
    const { client } = browser({
      ...signIn,
      'POST /auth/identity/factors/totp/enrollment': tasselliSuccessResponse({ challengeId: 'ch-1', sharedSecret: 'KEY', provisioningUri: 'otpauth://totp/x', expiresAt: in5() }),
      'POST /auth/identity/factors/totp/enrollment/complete': tasselliSuccessResponse({ signInAgainForMfa: false }),
    });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    await client.operation('/factors/totp/enrollment', { name: 'Phone' });
    const cancelled = await client.operation('/cancel');
    assert.equal(cancelled.state?.status, 'authenticated');
    // The challenge is gone: a completion without a new begin is refused before it reaches the backend.
    let code = '';
    try {
      await client.operation('/factors/totp/enrollment/complete', { code: '123456' });
    } catch (error) {
      code = (error as { code: string }).code;
    }
    assert.equal(code, 'Bff.ChallengeExpired');
  });

  test('removal, recovery codes and revocation use the documented operations and answers', async () => {
    const { client } = browser({
      ...signIn,
      'DELETE /auth/identity/factors/f-1': new Response(null, { status: 204 }),
      'POST /auth/identity/factors/recovery-codes': tasselliSuccessResponse({ codes: ['aaaa-1111', 'bbbb-2222'] }),
    });
    await client.operation('/login/password', { login: 'ada', password: 'pw' });
    await client.operation('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
    const codes = await client.operation<{ codes: string[] }>('/factors/recovery-codes');
    assert.deepEqual(codes.value?.codes, ['aaaa-1111', 'bbbb-2222']);
    assert.isTrue(Array.isArray(codes.value?.codes) && codes.value.codes.every((item) => typeof item === 'string'));
  });
});

test('the browser helpers load without a browser and refuse a ceremony in one that lacks WebAuthn', async () => {
  let name = '';
  try {
    await getPasskey({ challenge: 'AQ' });
  } catch (error) {
    name = (error as { name: string }).name;
  }
  assert.equal(name, 'NotSupportedError');
});
