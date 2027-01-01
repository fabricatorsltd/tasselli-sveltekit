import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliErrorResponse, tasselliSuccessResponse } from './testing.ts';

// Tasselli 0.36's fresh factor for account changes (RFC 0010) as the ceremonies see it: a step-up or reauthentication
// begun with `purpose: 'accountChange'` holds its proof with that purpose, only an account change write sends it, a
// refusal for a missing proof reaches the browser as a step-up refusal that names the purpose, and in Session mode
// nothing of it is sent.

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-tasselli-';
const in5 = () => new Date(Date.now() + 300_000).toISOString();
const freshFactor = { mode: 'freshFactor', removalLevel: 'matchRemoved', maximumAgeSeconds: 300 };
const states = (overrides: Record<string, unknown> = {}) => Array.from({ length: 12 }, () => tasselliSuccessResponse(tasselliAuthenticationState(overrides)));
const proofAnswer = (proof: string) => tasselliSuccessResponse({ proof, assurance: 'multiFactor', expiresAt: in5() });
const changeRefusal = (level: string, methods: unknown[]) => tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level, methods } });
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

function setup(routes: Record<string, Handler[]>) {
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const table = ceremonyTable();
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [...table.routes] } });
  const ceremonies = createCeremonies({ config, session, elevation: createElevation({ session }), table });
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
  async function op(path: string, body: unknown = {}, request: { method?: string } = {}) {
    if (!csrf) await state();
    const response = await send(ceremonies.operation(path), {
      method: request.method ?? 'POST',
      url: `https://app.example/api${path}`,
      headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': newId() },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json };
  }
  const withContext = async <T>(action: (context: Ctx) => T | Promise<T>): Promise<T> => {
    if (!id) await state();
    return layer.withContext(requestEvent({ cookies: { '__Host-app-context': id! } }), async (context) => action(context));
  };
  const sent = (method: string, path: string) => fake.calls.filter((request) => request.method === method && new URL(request.url).pathname === path);
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { op, state, withContext, sent, calls };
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

const body = async (request: Request | undefined) => (request ? await request.clone().text() : undefined);
const header = (request: Request | undefined) => request?.headers.get('x-tasselli-step-up') ?? null;

test('in Session mode a step-up sends no purpose, the password change sends no held proof and leaves it, and another purpose is refused unsent', async () => {
  const { op, state, withContext, sent } = setup({
    'POST /auth/identity/step-up/totp': [tasselliSuccessResponse({ challengeId: 'ch-1', expiresAt: in5() })],
    'POST /auth/identity/step-up/totp/complete': [proofAnswer('plain-proof')],
    'POST /auth/identity/password': [tasselliSuccessResponse({ restrictionLifted: false, otherSessionsRevoked: 0 })],
    'DELETE /auth/identity/factors/f-1': [new Response(null, { status: 204 })],
    'GET /auth/identity/state': states(),
  });
  await withContext(signedIn);
  assert.strictEqual((await op('/step-up/totp')).status, 200);
  assert.strictEqual(await body(sent('POST', '/auth/identity/step-up/totp')[0]), '{}');
  await op('/step-up/totp/complete', { code: '123456' });
  assert.deepEqual((await state()).stepUpProof, { expiresAt: (await state()).stepUpProof.expiresAt }, 'a plain proof names no purpose');
  assert.strictEqual((await op('/password/change', { currentPassword: 'old', newPassword: 'a new horse battery' })).status, 200);
  assert.isNull(header(sent('POST', '/auth/identity/password')[0]), 'the password change sends no plain proof');
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.stepUp?.used]), ['plain-proof', undefined], 'and leaves it held and unspent');
  assert.strictEqual((await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' })).status, 200);
  assert.strictEqual(header(sent('DELETE', '/auth/identity/factors/f-1')[0]), 'plain-proof', 'a factor write sends it as before');
  for (const purpose of ['other', 'AccountChange', '', 7]) {
    const refused = await op('/step-up/totp', { purpose });
    assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput'], String(purpose));
  }
  assert.lengthOf(sent('POST', '/auth/identity/step-up/totp'), 1);
});

test('an account change step-up holds its proof with the purpose, one change spends it and the next change sends none', async () => {
  const { op, state, withContext, sent } = setup({
    'POST /auth/identity/step-up/totp': [tasselliSuccessResponse({ challengeId: 'ch-1', expiresAt: in5() })],
    'POST /auth/identity/step-up/totp/complete': [proofAnswer('change-proof')],
    'POST /auth/identity/factors/recovery-codes': [tasselliSuccessResponse({ codes: ['a'.repeat(32)] }), changeRefusal('multiFactor', ['totp', 'passkey'])],
    'GET /auth/identity/state': states({ accountChange: freshFactor }),
  });
  await withContext(signedIn);
  await op('/step-up/totp', { purpose: 'accountChange' });
  assert.deepEqual(JSON.parse((await body(sent('POST', '/auth/identity/step-up/totp')[0]))!), { purpose: 'accountChange' });
  await op('/step-up/totp/complete', { code: '123456' });
  assert.deepEqual(JSON.parse((await body(sent('POST', '/auth/identity/step-up/totp/complete')[0]))!), { code: '123456', challengeId: 'ch-1' }, 'the completion names no purpose');
  const read = await state();
  assert.strictEqual(read.stepUpProof.purpose, 'accountChange');
  assert.deepEqual(read.identity.accountChange, freshFactor);
  assert.notInclude(JSON.stringify(read), 'change-proof');
  assert.strictEqual((await op('/factors/recovery-codes')).status, 200);
  const second = await op('/factors/recovery-codes');
  assert.deepEqual([second.status, second.body.code, second.body.params], [409, 'Bff.StepUpRequired', { purpose: 'accountChange', level: 'multiFactor', methods: 'totp,passkey' }]);
  const [first, again] = sent('POST', '/auth/identity/factors/recovery-codes');
  assert.strictEqual(header(first), 'change-proof');
  assert.isNull(header(again), 'one proof covers one change');
});

test('a held account change proof is neither sent nor spent by a write that is no account change', async () => {
  const { op, state, withContext, sent } = setup({
    'POST /auth/identity/reauthentication/password': [proofAnswer('change-proof')],
    'DELETE /auth/identity/login-providers/google': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })],
    'DELETE /auth/identity/factors/f-1': [new Response(null, { status: 204 })],
    'GET /auth/identity/state': states({ accountChange: freshFactor }),
  });
  await withContext(signedIn);
  await op('/reauthentication/password', { password: 'secret', purpose: 'accountChange' });
  assert.deepEqual(JSON.parse((await body(sent('POST', '/auth/identity/reauthentication/password')[0]))!), { password: 'secret', purpose: 'accountChange' });
  const unlink = await op('/login-providers/remove', { providerId: 'google' }, { method: 'DELETE' });
  assert.deepEqual([unlink.status, unlink.body.code, unlink.body.params], [409, 'Bff.StepUpRequired', { reason: 'Authentication.StepUpRequired' }]);
  assert.isNull(header(sent('DELETE', '/auth/identity/login-providers/google')[0]), 'Tasselli refuses it anywhere else');
  assert.strictEqual((await state()).stepUpProof?.purpose, 'accountChange', 'still held for its change');
  assert.strictEqual((await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' })).status, 200);
  assert.strictEqual(header(sent('DELETE', '/auth/identity/factors/f-1')[0]), 'change-proof');
});

test('the password change sends a held account change proof once, and its refusal for a missing one asks for a step-up with the purpose', async () => {
  const { op, withContext, sent } = setup({
    'POST /auth/identity/step-up/passkey': [tasselliSuccessResponse({ challengeId: 'ch-2', publicKey: { challenge: 'c' }, expiresAt: in5() })],
    'POST /auth/identity/step-up/passkey/complete': [proofAnswer('passkey-proof')],
    'POST /auth/identity/password': [tasselliSuccessResponse({ restrictionLifted: true, otherSessionsRevoked: 1 }), changeRefusal('multiFactor', ['passkey', 'deviceKey'])],
    'GET /auth/identity/state': states({ accountChange: freshFactor }),
  });
  await withContext(signedIn);
  await op('/step-up/passkey', { purpose: 'accountChange' });
  await op('/step-up/passkey/complete', { credential: { id: 'c' } });
  const changed = await op('/password/change', { currentPassword: 'old', newPassword: 'a new horse battery' });
  assert.deepEqual([changed.status, changed.body.value], [200, { restrictionLifted: true, otherSessionsRevoked: 1 }]);
  const refused = await op('/password/change', { currentPassword: 'old', newPassword: 'another horse battery' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.params], [409, 'Bff.StepUpRequired', { purpose: 'accountChange', level: 'multiFactor', methods: 'passkey' }]);
  const [first, second] = sent('POST', '/auth/identity/password');
  assert.strictEqual(header(first), 'passkey-proof');
  assert.isNull(header(second));
});

test('a refusal that names no method this browser can use keeps an empty methods, and a first-factor level says so', async () => {
  const { op, withContext } = setup({
    'DELETE /auth/identity/factors/f-1': [changeRefusal('multiFactor', ['deviceKey'])],
    'POST /auth/identity/factors/totp/enrollment': [changeRefusal('primary', [])],
    'GET /auth/identity/state': states({ accountChange: freshFactor }),
  });
  await withContext(signedIn);
  const removal = await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  assert.deepEqual([removal.status, removal.body.code, removal.body.params], [409, 'Bff.StepUpRequired', { purpose: 'accountChange', level: 'multiFactor', methods: '' }]);
  const enrollment = await op('/factors/totp/enrollment', { name: 'Phone' });
  assert.deepEqual([enrollment.status, enrollment.body.code, enrollment.body.params], [409, 'Bff.StepUpRequired', { purpose: 'accountChange', level: 'primary', methods: '' }]);
});

test('a removal refused for a recent factor passes as it is with availableAt, and spends the proof', async () => {
  const availableAt = '2026-12-19T10:00:00+00:00';
  const { op, withContext } = setup({
    'DELETE /auth/identity/factors/f-1': [tasselliErrorResponse('Authentication.RecentFactorCooldown', { status: 409, type: 3, error: { availableAt } })],
    'GET /auth/identity/state': states({ accountChange: freshFactor }),
  });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'change-proof', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t'), purpose: 'accountChange' };
  });
  const refused = await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.params], [409, 'Authentication.RecentFactorCooldown', { availableAt }]);
  assert.isTrue(await withContext((context) => context.stepUp?.used === true));
});

test('in FreshFactor mode a held plain proof sent to a change is refused by the host, dropped, and asks a step-up again', async () => {
  const { op, withContext, sent } = setup({
    'DELETE /auth/identity/factors/f-1': [tasselliErrorResponse('Authentication.InvalidProof', { status: 400 })],
    'GET /auth/identity/state': states({ accountChange: freshFactor }),
  });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'plain-proof', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  const refused = await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  assert.deepEqual([refused.status, refused.body.code, refused.body.params], [409, 'Bff.StepUpRequired', undefined]);
  assert.strictEqual(header(sent('DELETE', '/auth/identity/factors/f-1')[0]), 'plain-proof');
  assert.isUndefined(await withContext((context) => context.stepUp));
});

test('a used or expired account change proof does not go with the password change, which is refused for a new one', async () => {
  for (const held of [{ used: true, expiresAt: Date.now() + 60_000 }, { expiresAt: Date.now() - 1 }]) {
    const { op, withContext, sent } = setup({
      'POST /auth/identity/password': [changeRefusal('multiFactor', ['totp'])],
      'GET /auth/identity/state': states({ accountChange: freshFactor }),
    });
    await withContext((context) => {
      signedIn(context);
      context.stepUp = { token: 'change-proof', binding: (context.bindingId ??= 'binding-t'), purpose: 'accountChange', ...held };
    });
    const refused = await op('/password/change', { currentPassword: 'old', newPassword: 'a new horse battery' });
    assert.deepEqual([refused.status, refused.body.params], [409, { purpose: 'accountChange', level: 'multiFactor', methods: 'totp' }], JSON.stringify(held));
    assert.isNull(header(sent('POST', '/auth/identity/password')[0]), JSON.stringify(held));
  }
});

test('an account change proof held under another binding is never sent: the change asks a step-up and reaches nothing', async () => {
  const { op, withContext, calls } = setup({ 'GET /auth/identity/state': states({ accountChange: freshFactor }) });
  await withContext((context) => {
    signedIn(context);
    context.bindingId = 'binding-now';
    context.stepUp = { token: 'change-proof', expiresAt: Date.now() + 60_000, binding: 'binding-before', purpose: 'accountChange' };
  });
  const refused = await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired']);
  assert.notInclude(calls(), 'DELETE /auth/identity/factors/f-1');
});

test('accountChange belongs to a signed-in write or start that is no proof', () => {
  const read = { kind: 'read', access: 'session', method: 'GET', path: '/x', fields: {}, accountChange: true } as const;
  const proof = { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, proof: true, accountChange: true } as const;
  const anonymous = { kind: 'write', access: 'anonymous', method: 'POST', path: '/x', fields: {}, accountChange: true } as const;
  for (const value of [read, proof, anonymous]) assert.throws(() => ceremonyTable({ entries: { '/x': value } }), TypeError);
  assert.isTrue(ceremonyTable().entries['/factors/remove']!.accountChange);
  assert.isUndefined(ceremonyTable().entries['/factors/rename']!.accountChange);
});
