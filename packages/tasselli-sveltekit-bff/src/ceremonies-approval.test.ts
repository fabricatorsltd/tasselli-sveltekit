import { assert, test, vi } from 'vitest';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable, createCeremonies, field, tasselliCeremonies, type CeremonyEntry } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliCookie, tasselliErrorResponse, tasselliGrantCookies, tasselliLoginSecondFactor, tasselliLoginSignedIn, tasselliSessionContext, tasselliSessionResponse, tasselliSuccessResponse } from './testing.ts';
import type { UpstreamObservation } from './transport.ts';

// Tasselli 0.39's QR approval with the device key (RFC 0011) as the ceremonies see it: a begin checked member by member,
// polls that change nothing while the person has not approved, one backend request id per code at sign-in, and a proof
// held for what the approval was begun for.

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.repeat(40), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.repeat(43), singleNode: 'true' }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-tasselli-';
const identity = '/auth/identity';
const signIn = '/login/second-factor/device-key-approval';
const stepUp = '/step-up/device-key-approval';
const signInRoute = `POST ${identity}/login/browser/second-factor/device-key-approval`;
const stepUpRoute = `POST ${identity}/step-up/device-key-approval`;
const inSeconds = (count: number) => new Date(Date.now() + count * 1000).toISOString();
const first = 'A'.repeat(43);
const second = 'B'.repeat(43);
const code = (approvalId = first, members: Record<string, unknown> = {}) => ({ approvalId, link: `https://app.example/approve#${approvalId}`, number: '42', expiresAt: inSeconds(120), retryAfterSeconds: 2, ...members });
const begun = (approvalId = first, members: Record<string, unknown> = {}) => tasselliSuccessResponse(code(approvalId, members));
const waiting = (status: unknown = 'pending', retryAfterSeconds: unknown = 2) => tasselliSuccessResponse({ status, retryAfterSeconds }, { status: 202 });
const refused = (name: string, status: number) => tasselliErrorResponse(`Authentication.${name}`, { status });
const lost = () => new Response(null, { status: 502 });
const signedInAnswer = () => {
  const headers = new Headers();
  for (const line of tasselliGrantCookies({ client: 'binding-2' })) headers.append('set-cookie', line);
  return tasselliSuccessResponse(tasselliLoginSignedIn(), { headers });
};
const states = (overrides: Record<string, unknown> = {}) => Array.from({ length: 12 }, () => tasselliSuccessResponse(tasselliAuthenticationState(overrides)));
const proofAnswer = (proof = 'approval-proof') => tasselliSuccessResponse({ proof, assurance: 'multiFactor', expiresAt: inSeconds(60) });
const projectId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const challengeId = 'c'.repeat(22);
const remove: Record<string, CeremonyEntry> = {
  '/projects/delete': { kind: 'write', access: 'session', method: 'DELETE', path: '/projects/{id}', fields: { id: field.text(36, { pattern: /^[0-9a-f-]{36}$/ }) }, confirm: true },
};
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

function setup(routes: Record<string, Handler[]>, options: { observe?: (observation: UpstreamObservation) => void } = {}) {
  const memory = memoryContextStore();
  let writes = 0;
  const store = { ...memory, write: (...args: Parameters<typeof memory.write>) => (writes++, memory.write(...args)) } as typeof memory;
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const table = ceremonyTable({ entries: { ...actionConfirmation(), ...remove } });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [...table.routes], ...(options.observe ? { observe: options.observe } : {}) } });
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
  async function op(path: string, body: unknown = {}, request: { requestId?: string; method?: string; headers?: Record<string, string> } = {}) {
    if (!csrf) await state();
    const response = await send(ceremonies.operation(path), {
      method: request.method ?? 'POST',
      url: `https://app.example/api${path}`,
      headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': request.requestId ?? newId(), ...request.headers },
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
  const sent = async (route: string) => Promise.all(fake.calls.filter((request) => `${request.method} ${new URL(request.url).pathname}` === route).map(async (request) => JSON.parse((await request.clone().text()) || '{}') as Record<string, unknown>));
  const headers = (route: string) => fake.calls.filter((request) => `${request.method} ${new URL(request.url).pathname}` === route).map((request) => request.headers.get('x-tasselli-step-up'));
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { op, state, withContext, sent, headers, calls, writes: () => writes };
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

// A pending login that offers the approval, up to its first code.
function login(routes: Record<string, Handler[]>, options: { methods?: string[]; observe?: (observation: UpstreamObservation) => void } = {}) {
  return setup(
    {
      'GET /auth/session/browser/context': [tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [tasselliCookie(`${prefix}client`, 'binding-1', { maxAge: 30 * 86_400 })] })],
      [`POST ${identity}/login/browser/password`]: [tasselliSuccessResponse(tasselliLoginSecondFactor({ continuation: 'cont-1', methods: options.methods ?? ['deviceKey', 'deviceKeyApproval', 'recovery'] }))],
      [`GET ${identity}/state`]: states(),
      ...routes,
    },
    options,
  );
}

test('a sign-in shows the code, waits with 202 and no receipt, state read or context write, and signs in under one request id', async () => {
  const observed: UpstreamObservation[] = [];
  const { op, state, withContext, sent, calls, writes } = login(
    { [signInRoute]: [begun()], [`${signInRoute}/complete`]: [waiting(), waiting(), waiting('opened', 3), signedInAnswer()] },
    { observe: (item) => void observed.push(item) },
  );
  const asked = await op('/login/password', { login: 'a', password: 'p' });
  assert.deepEqual(asked.body.value.methods, ['deviceKeyApproval', 'recovery']);
  assert.deepEqual((await state()).methods, ['deviceKeyApproval', 'recovery']);

  const begin = await op(signIn);
  assert.deepEqual([begin.status, begin.body.state], [200, null]);
  assert.deepEqual(Object.keys(begin.body.value), ['approvalId', 'link', 'number', 'expiresAt', 'expiresInSeconds', 'retryAfterSeconds']);
  assert.deepEqual([begin.body.value.link, begin.body.value.number, begin.body.value.retryAfterSeconds], [`https://app.example/approve#${first}`, '42', 2]);
  assert.isTrue(begin.body.value.expiresInSeconds > 115 && begin.body.value.expiresInSeconds <= 120);
  assert.deepEqual(await sent(signInRoute), [{ continuation: 'cont-1' }]);

  const poll = () => op(`${signIn}/complete`, { approvalId: first });
  const receipts = await withContext((context) => context.receipts?.length);
  assert.deepEqual(await poll(), { status: 202, body: { state: null, value: { status: 'pending', retryAfterSeconds: 2 } } });
  const before = { calls: calls().length, writes: writes() };
  assert.strictEqual((await poll()).status, 202);
  assert.deepEqual((await poll()).body.value, { status: 'opened', retryAfterSeconds: 3 });
  assert.deepEqual([calls().length - before.calls, writes() - before.writes], [2, 0], 'a waiting poll is one backend call and no context write');
  assert.strictEqual(await withContext((context) => context.receipts?.length), receipts, 'and no receipt');

  const done = await poll();
  assert.deepEqual([done.status, done.body.state.status, done.body.value.status], [200, 'authenticated', 'signedIn']);
  const polls = await sent(`${signInRoute}/complete`);
  assert.deepEqual(polls.map(({ requestId: _requestId, ...rest }) => rest), Array.from({ length: 4 }, () => ({ approvalId: first, continuation: 'cont-1' })));
  assert.match(polls[0]!.requestId as string, /^[A-Za-z0-9_-]{43}$/);
  assert.lengthOf([...new Set(polls.map((item) => item.requestId))], 1, 'one request id per code');
  assert.deepEqual(await withContext((context) => [context.pending, context.enrollment, context.loginStep]), [undefined, undefined, undefined]);
  assert.lengthOf(observed.filter((item) => item.operation === 'sign_in'), 1, 'the polls are not counted as sign-ins');
});

test('the begin answer and the waiting answer are checked member by member', async () => {
  const bad: Record<string, unknown>[] = [
    { approvalId: 'short' },
    { approvalId: undefined },
    { link: `http://app.example/approve#${first}` },
    { link: `https://app.example/approve#${second}` },
    { link: `https://app.example/approve?id=1#${first}` },
    { link: `https://user:pw@app.example/approve#${first}` },
    { link: `https://app.example/approve#x#${first}` },
    { link: `javascript:alert(1)#${first}` },
    { link: 7 },
    { number: '7' },
    { number: '05' },
    { number: 42 },
    { number: '421' },
    { expiresAt: 'soon' },
    { expiresAt: undefined },
    { retryAfterSeconds: 0 },
    { retryAfterSeconds: 61 },
    { retryAfterSeconds: '2' },
  ];
  const { op, withContext } = setup({ [stepUpRoute]: [...bad.map((members) => begun(first, members)), begun()], [`${stepUpRoute}/complete`]: [waiting('approved'), waiting(null), waiting('pending', 0), waiting('pending', null), tasselliSuccessResponse({ status: 'pending', retryAfterSeconds: 2 }), waiting()] });
  await withContext(signedIn);
  for (const members of bad) {
    const answer = await op(stepUp);
    assert.deepEqual([answer.status, answer.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(members));
    assert.notInclude(JSON.stringify(answer.body), first);
    assert.isUndefined(await withContext((context) => context.enrollment));
  }
  await op(stepUp);
  for (let count = 0; count < 4; count++) assert.strictEqual((await op(`${stepUp}/complete`, { approvalId: first })).body.code, 'Bff.InvalidBackendResponse');
  assert.strictEqual((await op(`${stepUp}/complete`, { approvalId: first })).status, 502, 'a 200 that still waits is no proof');
});

test('a lost answer, a 5xx, a 429 and a conflict keep the code and its request id', async () => {
  const { op, sent, withContext } = login({
    [signInRoute]: [begun()],
    [`${signInRoute}/complete`]: [lost(), () => Promise.reject(new TypeError('network')), refused('AttemptsExceeded', 429), refused('Conflict', 409), signedInAnswer()],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  await op(signIn);
  const statuses: number[] = [];
  for (let count = 0; count < 4; count++) {
    statuses.push((await op(`${signIn}/complete`, { approvalId: first })).status);
    assert.strictEqual(await withContext((context) => context.enrollment?.challengeId), first);
  }
  assert.deepEqual(statuses, [502, 503, 429, 409]);
  assert.strictEqual((await op(`${signIn}/complete`, { approvalId: first })).body.state.status, 'authenticated');
  const polls = await sent(`${signInRoute}/complete`);
  assert.lengthOf(polls, 5);
  assert.lengthOf([...new Set(polls.map((item) => item.requestId))], 1);
});

test('a browser that lost the sign-in answer gets it from the receipt of the same request', async () => {
  const { op, sent } = login({ [signInRoute]: [begun()], [`${signInRoute}/complete`]: [signedInAnswer()] });
  await op('/login/password', { login: 'a', password: 'p' });
  await op(signIn);
  const requestId = newId();
  await op(`${signIn}/complete`, { approvalId: first }, { requestId });
  assert.strictEqual((await op(`${signIn}/complete`, { approvalId: first }, { requestId })).body.state.status, 'authenticated');
  assert.lengthOf(await sent(`${signInRoute}/complete`), 1);
});

test('a begin replayed from its receipt counts the seconds left again, and one whose code expired is sent again', async () => {
  const { op, sent, withContext } = setup({ [`GET ${identity}/state`]: states(), [stepUpRoute]: [begun(), begun(second)] });
  await withContext(signedIn);
  const requestId = newId();
  const begin = async () => (await op(stepUp, {}, { requestId })).body;
  assert.isAbove((await begin()).value.expiresInSeconds, 115);
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
  try {
    const replayed = await begin();
    assert.strictEqual(replayed.value.approvalId, first);
    assert.approximately(replayed.value.expiresInSeconds, 30, 2);
    assert.lengthOf(await sent(stepUpRoute), 1);
    clock.mockReturnValue(now + 125_000);
    await withContext((context) => void (context.cookies[`${prefix}access`]!.expiresAt = now + 600_000));
    // The second answer of the host was made at the real time: it only has to be asked for.
    await begin();
    assert.lengthOf(await sent(stepUpRoute), 2);
  } finally {
    clock.mockRestore();
  }
  assert.strictEqual(await withContext((context) => context.enrollment?.challengeId), second);
});

test('a sign-in poll refused as InvalidProof goes once more with the same request id; refused again, only the code ends', async () => {
  const { op, state, sent, withContext } = login({
    [signInRoute]: [begun(), begun(second, { number: '77' })],
    [`${signInRoute}/complete`]: [waiting(), refused('InvalidProof', 400), refused('InvalidProof', 400), refused('InvalidProof', 400), signedInAnswer()],
  });
  await op('/login/password', { login: 'a', password: 'p' });
  await op(signIn);
  await op(`${signIn}/complete`, { approvalId: first });
  const spent = await op(`${signIn}/complete`, { approvalId: first });
  assert.deepEqual([spent.status, spent.body.code], [400, 'Authentication.InvalidProof']);
  assert.lengthOf(await sent(`${signInRoute}/complete`), 3);
  const after = await state();
  assert.deepEqual([after.status, after.flowError], ['second-factor-required', undefined], 'the login still waits');
  assert.deepEqual(await withContext((context) => [context.enrollment, context.loginStep]), [undefined, undefined]);
  assert.strictEqual((await op(`${signIn}/complete`, { approvalId: first })).body.code, 'Bff.ChallengeExpired', 'the spent code is not polled again');

  await op(signIn);
  assert.strictEqual((await op(`${signIn}/complete`, { approvalId: second })).body.state.status, 'authenticated');
  const ids = (await sent(`${signInRoute}/complete`)).map((item) => item.requestId);
  assert.deepEqual([new Set(ids.slice(0, 3)).size, new Set(ids.slice(3)).size, new Set(ids).size], [1, 1, 2], 'a new code has a request id of its own');
});

test('a refusal and an expiry end the code, never the login', async () => {
  for (const [name, status] of [['ApprovalRefused', 409], ['ApprovalExpired', 409]] as const) {
    const { op, state, withContext } = login({ [signInRoute]: [begun()], [`${signInRoute}/complete`]: [waiting(), refused(name, status)] });
    await op('/login/password', { login: 'a', password: 'p' });
    await op(signIn);
    await op(`${signIn}/complete`, { approvalId: first });
    const answer = await op(`${signIn}/complete`, { approvalId: first });
    assert.deepEqual([answer.status, answer.body.code], [status, `Authentication.${name}`]);
    assert.strictEqual((await state()).status, 'second-factor-required');
    assert.deepEqual(await withContext((context) => [context.enrollment, context.loginStep]), [undefined, undefined]);
  }
});

test('a login the access policy denies after the approval is over, and a begin with a spent continuation too', async () => {
  const denied = login({ [signInRoute]: [begun()], [`${signInRoute}/complete`]: [refused('AccessDenied', 403)] });
  await denied.op('/login/password', { login: 'a', password: 'p' });
  await denied.op(signIn);
  assert.strictEqual((await denied.op(`${signIn}/complete`, { approvalId: first })).body.code, 'Authentication.AccessDenied');
  assert.strictEqual((await denied.state()).status, 'anonymous');

  const spent = login({ [signInRoute]: [refused('InvalidProof', 400)] });
  await spent.op('/login/password', { login: 'a', password: 'p' });
  const answer = await spent.op(signIn);
  assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.FlowExpired']);
  assert.strictEqual((await spent.state()).status, 'anonymous');
});

test('a tab polls only the code it shows: a newer code answers it as expired and is left alone', async () => {
  const { op, calls, withContext } = login({ [signInRoute]: [begun(), begun(second)], [`${signInRoute}/complete`]: [waiting()] });
  await op('/login/password', { login: 'a', password: 'p' });
  await op(signIn);
  await op(signIn);
  const sentBefore = calls().length;
  const stale = await op(`${signIn}/complete`, { approvalId: first });
  assert.deepEqual([stale.status, stale.body.code], [409, 'Bff.ChallengeExpired']);
  assert.strictEqual(calls().length, sentBefore, 'nothing was sent');
  assert.strictEqual(await withContext((context) => context.enrollment?.challengeId), second);
  assert.strictEqual((await op(`${signIn}/complete`, { approvalId: second })).status, 202);
  for (const body of [{}, { approvalId: 'short' }, { approvalId: `${first}=` }, { approvalId: first, requestId: newId() }, { approvalId: first, rememberFactor: true }]) {
    assert.strictEqual((await op(`${signIn}/complete`, body)).body.code, 'Bff.InvalidInput', JSON.stringify(body));
  }
});

test('a login that does not offer the approval refuses it before any call', async () => {
  const { op, calls } = login({}, { methods: ['totp'] });
  await op('/login/password', { login: 'a', password: 'p' });
  const before = calls().length;
  assert.deepEqual([(await op(signIn)).body.code, (await op(`${signIn}/complete`, { approvalId: first })).body.code], ['Bff.MethodNotOffered', 'Bff.MethodNotOffered']);
  assert.strictEqual(calls().length, before);
});

test('a step-up approval is held as a proof the browser never sees; a plain one names no purpose', async () => {
  const { op, state, sent, headers, withContext } = setup({
    [`GET ${identity}/state`]: states(),
    [stepUpRoute]: [begun()],
    [`${stepUpRoute}/complete`]: [waiting(), waiting('opened'), proofAnswer()],
    [`DELETE ${identity}/factors/f-1`]: [new Response(null, { status: 204 })],
  });
  await withContext(signedIn);
  await op(stepUp);
  assert.deepEqual(await sent(stepUpRoute), [{}]);
  assert.strictEqual((await op(`${stepUp}/complete`, { approvalId: first })).status, 202);
  assert.strictEqual((await op(`${stepUp}/complete`, { approvalId: first })).body.value.status, 'opened');
  const done = await op(`${stepUp}/complete`, { approvalId: first });
  assert.deepEqual([done.status, done.body.value], [200, undefined]);
  assert.notInclude(JSON.stringify(done.body), 'approval-proof');
  assert.deepEqual(await sent(`${stepUpRoute}/complete`), Array.from({ length: 3 }, () => ({ approvalId: first })), 'a step-up poll has no request id');
  assert.isUndefined((await state()).stepUpProof.purpose);
  await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' });
  assert.deepEqual(headers(`DELETE ${identity}/factors/f-1`), ['approval-proof']);
});

test('a step-up poll refused as InvalidProof is not sent again and ends the code', async () => {
  const { op, sent, withContext } = setup({ [`GET ${identity}/state`]: states(), [stepUpRoute]: [begun()], [`${stepUpRoute}/complete`]: [refused('InvalidProof', 400)] });
  await withContext(signedIn);
  await op(stepUp);
  assert.strictEqual((await op(`${stepUp}/complete`, { approvalId: first })).body.code, 'Authentication.InvalidProof');
  assert.lengthOf(await sent(`${stepUpRoute}/complete`), 1);
  assert.isUndefined(await withContext((context) => context.enrollment));
});

test('an approval begun for an account change holds its proof for one, and the refusal names the method', async () => {
  const { op, state, sent, headers, withContext } = setup({
    [`GET ${identity}/state`]: states({ accountChange: { mode: 'freshFactor', removalLevel: 'matchRemoved', maximumAgeSeconds: 300 } }),
    [stepUpRoute]: [begun()],
    [`${stepUpRoute}/complete`]: [proofAnswer('change-proof')],
    [`POST ${identity}/factors/recovery-codes`]: [tasselliErrorResponse('Authentication.AccountChangeProofRequired', { status: 401, type: 4, error: { level: 'multiFactor', methods: ['deviceKeyApproval', 'deviceKey'] } }), tasselliSuccessResponse({ codes: ['a'.repeat(32)] })],
  });
  await withContext(signedIn);
  const asked = await op('/factors/recovery-codes');
  assert.deepEqual([asked.body.code, asked.body.params], ['Bff.StepUpRequired', { purpose: 'accountChange', level: 'multiFactor', methods: 'deviceKeyApproval' }]);
  await op(stepUp, { purpose: 'accountChange' });
  assert.deepEqual(await sent(stepUpRoute), [{ purpose: 'accountChange' }]);
  await op(`${stepUp}/complete`, { approvalId: first });
  assert.strictEqual((await state()).stepUpProof.purpose, 'accountChange');
  assert.strictEqual((await op('/factors/recovery-codes')).status, 200);
  assert.deepEqual(headers(`POST ${identity}/factors/recovery-codes`), [null, 'change-proof']);
});

test('an approval for an action names its challenge, which stays in the BFF, and only its verification sends the proof', async () => {
  const { op, state, sent, headers, withContext } = setup({
    [`GET ${identity}/state`]: states({ features: { actionConfirmation: true } }),
    [`DELETE /projects/${projectId}`]: [
      tasselliErrorResponse('Authentication.ActionConfirmationRequired', {
        status: 403,
        type: 5,
        error: { challengeId, action: 'project.delete', reason: 'required', resource: { kind: 'project', displayName: 'Billing API' }, count: 1, phrase: null, assurance: { level: 'multiFactor', maximumAgeSeconds: 300 }, methods: ['deviceKeyApproval', 'totp'], attemptsLeft: 5, expiresAt: inSeconds(300) },
      }),
    ],
    [stepUpRoute]: [begun()],
    [`${stepUpRoute}/complete`]: [proofAnswer('action-proof')],
    [`DELETE ${identity}/factors/f-1`]: [refused('StepUpRequired', 401)],
    [`POST ${identity}/action-confirmations/verify`]: [tasselliSuccessResponse({ ticket: `${challengeId}.${'k'.repeat(43)}`, expiresAt: inSeconds(60) })],
  });
  await withContext(signedIn);
  const originalRequestId = newId();
  const asked = await op('/projects/delete', { id: projectId }, { requestId: originalRequestId, method: 'DELETE', headers: { 'x-app-action-expected': '1' } });
  assert.deepEqual(asked.body.challenge.methods, ['deviceKeyApproval', 'totp']);
  assert.strictEqual((await op(stepUp, { originalRequestId, purpose: 'accountChange' })).body.code, 'Bff.InvalidInput');
  assert.strictEqual((await op(stepUp, { originalRequestId: newId() })).body.code, 'Bff.ChallengeExpired', 'a write the BFF does not hold');
  const begin = await op(stepUp, { originalRequestId });
  assert.deepEqual(await sent(stepUpRoute), [{ actionChallengeId: challengeId }]);
  assert.notInclude(JSON.stringify(begin.body), challengeId);
  await op(`${stepUp}/complete`, { approvalId: first });

  assert.isUndefined((await state()).stepUpProof, 'it serves no other step-up');
  assert.strictEqual((await op('/factors/remove', { factorId: 'f-1' }, { method: 'DELETE' })).body.code, 'Bff.StepUpRequired');
  assert.deepEqual(headers(`DELETE ${identity}/factors/f-1`), [null], 'another write goes without it');
  assert.strictEqual((await op(actionConfirmationOperations.verify, { originalRequestId })).status, 200);
  assert.deepEqual(headers(`POST ${identity}/action-confirmations/verify`), ['action-proof']);
});

test('a session under another binding cannot redeem the code', async () => {
  const { op, calls, withContext } = setup({ [`GET ${identity}/state`]: states(), [stepUpRoute]: [begun()] });
  await withContext(signedIn);
  await op(stepUp);
  await withContext((context) => void (context.bindingId = 'another-binding'));
  const before = calls().length;
  assert.strictEqual((await op(`${stepUp}/complete`, { approvalId: first })).body.code, 'Bff.ChallengeExpired');
  assert.strictEqual(calls().length, before);
});

test('nothing of a code is logged when a poll or a begin fails', async () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    const { op, withContext } = setup({ [`GET ${identity}/state`]: states(), [stepUpRoute]: [begun(first, { number: 'x' }), begun()], [`${stepUpRoute}/complete`]: [() => Promise.reject(new Error(`boom ${first} 42`)), waiting('bad')] });
    await withContext(signedIn);
    await op(stepUp);
    await op(stepUp);
    await op(`${stepUp}/complete`, { approvalId: first });
    await op(`${stepUp}/complete`, { approvalId: first });
  } finally {
    console.error = original;
  }
  assert.notInclude(lines.join('\n'), first);
  assert.notInclude(lines.join('\n'), '/approve');
});

test('the table refuses an approval entry that is neither step', () => {
  const begin = tasselliCeremonies[stepUp]!;
  const poll = tasselliCeremonies[`${stepUp}/complete`]!;
  const loginPoll = tasselliCeremonies[`${signIn}/complete`]!;
  const bad: [string, CeremonyEntry][] = [
    ['a begin with an answer list', { ...begin, answer: ['link'] }],
    ['a begin marked poll', { ...begin, approval: 'poll' }],
    ['a poll marked begin', { ...poll, approval: 'begin' }],
    ['a poll without its id', { ...poll, fields: {} }],
    ['a poll without a pattern', { ...poll, fields: { approvalId: field.text(43) } }],
    ['a sign-in poll with a new request id each time', { ...loginPoll, requestId: 'once' }],
    ['a sign-in poll that remembers the device', { ...loginPoll, fields: { ...loginPoll.fields, rememberFactor: field.flag({ optional: true }) } }],
  ];
  for (const [name, value] of bad) assert.throws(() => ceremonyTable({ enable: [], entries: { [stepUp]: value } }), TypeError, undefined, name);
});
