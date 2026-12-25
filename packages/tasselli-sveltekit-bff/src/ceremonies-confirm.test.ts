import { assert, test } from 'vitest';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable, createCeremonies, field, type CeremonyEntry, type CeremonyTable } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliErrorResponse, tasselliSessionContext, tasselliSessionErrorResponse, tasselliSessionResponse, tasselliSuccessResponse, tasselliCookie } from './testing.ts';

// Tasselli 0.34 action confirmation as the ceremonies see it: a confirmable product write, the challenge the host
// answers it with, the verification and the write sent again with its ticket.

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-tasselli-';
const in5 = () => new Date(Date.now() + 300_000).toISOString();
const client = () => tasselliCookie(`${prefix}client`, 'binding-1', { maxAge: 30 * 86_400 });
const contextAnswer = () => tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [client()] });
const capable = (features: unknown = { actionConfirmation: true }) => tasselliSuccessResponse(tasselliAuthenticationState({ features }));
const incapable = () => tasselliSuccessResponse(tasselliAuthenticationState());
const states = (count: number, answer = capable): Response[] => Array.from({ length: count }, () => answer());
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;

const projectId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const challengeId = 'c'.repeat(22);
const ticket = `${challengeId}.${'k'.repeat(43)}`;
const dropRule = field.text(36, { pattern: /^[0-9a-f-]{36}$/ });
const confirmable: Record<string, CeremonyEntry> = {
  '/projects/delete': { kind: 'write', access: 'session', method: 'DELETE', path: '/projects/{id}', fields: { id: dropRule }, confirm: true },
  '/projects/rename': { kind: 'write', access: 'session', method: 'POST', path: '/projects/{id}/rename', fields: { id: dropRule, name: field.text(80) }, confirm: true, answer: ['name'] },
};
const table = () => ceremonyTable({ enable: [], entries: { ...actionConfirmation(), ...confirmable } });

const challenge = (members: Record<string, unknown> = {}) =>
  tasselliErrorResponse('Authentication.ActionConfirmationRequired', {
    status: 403,
    type: 5,
    error: {
      challengeId,
      action: 'project.delete',
      reason: 'required',
      resource: { kind: 'project', displayName: 'Billing API' },
      count: 1,
      phrase: { text: 'Billing API', caseSensitive: false },
      assurance: null,
      methods: [],
      attemptsLeft: 5,
      expiresAt: in5(),
      ...members,
    },
  });
const verified = (value = ticket, expiresAt = in5()) => tasselliSuccessResponse({ ticket: value, expiresAt });

function setup(routes: Record<string, Handler[]>, options: { table?: CeremonyTable } = {}) {
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const tbl = options.table ?? table();
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [...tbl.routes] } });
  const ceremonies = createCeremonies({ config, session, elevation: createElevation({ session }), table: tbl });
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
    return { status: response.status, body: json, response };
  }
  const withContext = async <T>(action: (context: Ctx) => T | Promise<T>): Promise<T> => {
    if (!id) await state();
    return layer.withContext(requestEvent({ cookies: { '__Host-app-context': id! } }), async (context) => action(context));
  };
  const calls = () => fake.calls.map((request) => `${request.method} ${new URL(request.url).pathname}`);
  return { op, state, withContext, calls, requests: fake.calls };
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

const asked = { 'x-app-action-expected': '1' };
const del = (requestId: string, headers: Record<string, string> = asked) => ({ requestId, method: 'DELETE', headers });
const json = async (request: Request) => JSON.parse(await request.clone().text());
const upstream = (calls: string[]) => calls.filter((call) => !call.endsWith('/auth/identity/state'));

test('a confirmable first call asks the host for its guard, carries the minted key and holds the challenge', async () => {
  const { op, withContext, requests, calls } = setup({ 'GET /auth/identity/state': states(6), [`DELETE /projects/${projectId}`]: [challenge()] });
  await withContext(signedIn);
  const id = newId();
  const answer = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([answer.status, answer.body.code], [403, 'Bff.ActionConfirmationRequired']);
  assert.deepEqual(answer.body.challenge, {
    originalRequestId: id,
    action: 'project.delete',
    reason: 'required',
    resource: { kind: 'project', displayName: 'Billing API' },
    count: 1,
    phrase: { text: 'Billing API', caseSensitive: false },
    assurance: null,
    methods: [],
    attemptsLeft: 5,
    expiresAt: answer.body.challenge.expiresAt,
  });
  assert.notInclude(JSON.stringify(answer.body), challengeId, 'the challenge id stays in the Kit');
  const sent = requests.find((request) => request.method === 'DELETE')!;
  assert.strictEqual(sent.headers.get('x-tasselli-action-expected'), '1');
  assert.isNull(sent.headers.get('x-tasselli-action-ticket'));
  assert.match(sent.headers.get('idempotency-key')!, /^[A-Za-z0-9_-]{16,128}$/);
  const held = await withContext((context) => context.actionChallenges);
  assert.lengthOf(held!, 1);
  assert.deepEqual([held![0]!.requestId, held![0]!.operation, held![0]!.method, held![0]!.challengeId, held![0]!.key], [id, '/projects/delete', 'DELETE', challengeId, sent.headers.get('idempotency-key')]);
  assert.strictEqual(held![0]!.body, JSON.stringify({ id: projectId }));
  assert.isUndefined(held![0]!.ticket);
  assert.isUndefined(await withContext((context) => context.receipts?.find((receipt) => receipt.id === id)), 'the challenge leaves no terminal receipt');
  assert.deepEqual(upstream(calls()), [`DELETE /projects/${projectId}`]);
});

test('a first call without the capability is refused before anything is sent, and a classic write goes through', async () => {
  const { op, withContext, calls, requests } = setup({
    'GET /auth/identity/state': [...states(2, incapable), ...states(2, () => capable({})), ...states(3, incapable)],
    [`DELETE /projects/${projectId}`]: [new Response(null, { status: 204 })],
  });
  await withContext(signedIn);
  const refused = await op('/projects/delete', { id: projectId }, del(newId()));
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ActionConfirmationUnavailable']);
  const off = await op('/projects/delete', { id: projectId }, del(newId()));
  assert.strictEqual(off.body.code, 'Bff.ActionConfirmationUnavailable', 'a features member without the flag says no');
  assert.deepEqual(upstream(calls()), [], 'no upstream call');
  // After the classic confirmation the write proceeds as usual: no guard header, no ticket.
  const classic = await op('/projects/delete', { id: projectId }, del(newId(), {}));
  assert.strictEqual(classic.status, 200);
  const sent = requests.find((request) => request.method === 'DELETE')!;
  assert.isNull(sent.headers.get('x-tasselli-action-expected'));
  assert.isNull(sent.headers.get('x-tasselli-action-ticket'));
});

test('a challenge is answered even to a call that did not ask for the guard, and nothing is deleted', async () => {
  const { op, withContext } = setup({ 'GET /auth/identity/state': states(3), [`DELETE /projects/${projectId}`]: [challenge()] });
  await withContext(signedIn);
  const answer = await op('/projects/delete', { id: projectId }, del(newId(), {}));
  assert.deepEqual([answer.status, answer.body.code], [403, 'Bff.ActionConfirmationRequired']);
});

test('a malformed challenge is a 502 and holds nothing', async () => {
  const bad: Record<string, unknown>[] = [
    { challengeId: 'short' },
    { reason: 'other' },
    { resource: 'project' },
    { resource: { kind: 'project' } },
    { count: -1 },
    { count: 1.5 },
    { phrase: { text: 'x' } },
    { phrase: 'x' },
    { assurance: { level: 'multiFactor' } },
    { methods: ['sms'] },
    { methods: ['deviceKey'] },
    { methods: ['totp', 7] },
    { methods: 'totp' },
    { methods: ['totp', 'totp'] },
    { attemptsLeft: 'five' },
    { expiresAt: 'tomorrow' },
    { action: '' },
    { action: 'a'.repeat(129) },
    { resource: { kind: 'project', displayName: 'x'.repeat(201) } },
    { resource: { kind: 'project', displayName: 'a\u0007b' } },
  ];
  for (const members of bad) {
    const { op, withContext } = setup({ 'GET /auth/identity/state': states(3), [`DELETE /projects/${projectId}`]: [challenge(members)] });
    await withContext(signedIn);
    const answer = await op('/projects/delete', { id: projectId }, del(newId()));
    assert.deepEqual([answer.status, answer.body.code], [502, 'Bff.InvalidBackendResponse'], JSON.stringify(members));
    assert.isUndefined(await withContext((context) => context.actionChallenges), JSON.stringify(members));
  }
});

test('a body over the held limit is refused before the capability is read or anything is sent', async () => {
  const large = ceremonyTable({ enable: [], entries: { ...actionConfirmation(), '/notes/save': { kind: 'write', access: 'session', method: 'POST', path: '/notes', fields: { text: field.text(10_000) }, confirm: true } } });
  const { op, withContext, calls } = setup({}, { table: large });
  await withContext(signedIn);
  const answer = await op('/notes/save', { text: 'n'.repeat(9000) }, { requestId: newId(), headers: asked });
  assert.deepEqual([answer.status, answer.body.code], [413, 'Bff.InputTooLarge']);
  assert.deepEqual(calls(), []);
});

test('the verification sends the held challenge id and the phrase, holds the ticket and answers no value', async () => {
  const { op, withContext, requests } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [challenge(), challenge({ phrase: null })],
    'POST /auth/identity/action-confirmations/verify': [verified(), verified()],
  });
  await withContext(signedIn);
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  const answer = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'billing api' });
  assert.strictEqual(answer.status, 200);
  assert.notProperty(answer.body, 'value');
  assert.notInclude(JSON.stringify(answer.body), ticket, 'the ticket never reaches the browser');
  const sent = requests.find((request) => request.url.endsWith('/verify'))!;
  assert.deepEqual(await json(sent), { challengeId, phrase: 'billing api' });
  // An acknowledgement sends the member as null: Tasselli 0.34 reads it as required.
  const second = newId();
  await op('/projects/delete', { id: projectId }, del(second));
  await op(actionConfirmationOperations.verify, { originalRequestId: second });
  assert.deepEqual(await json(requests.filter((request) => request.url.endsWith('/verify')).at(-1)!), { challengeId, phrase: null });
  const held = (await withContext((context) => context.actionChallenges))![0]!;
  assert.strictEqual(held.ticket?.value, ticket);
  const receipts = await withContext((context) => JSON.stringify(context.receipts));
  assert.notInclude(receipts, ticket, 'nor a receipt');
});

test('the verification refuses an unknown request id, a phrase the challenge does not ask for and a missing one, before any call', async () => {
  const { op, withContext, calls } = setup({
    'GET /auth/identity/state': states(10),
    [`DELETE /projects/${projectId}`]: [challenge(), challenge({ phrase: null })],
  });
  await withContext(signedIn);
  const unknown = await op(actionConfirmationOperations.verify, { originalRequestId: 'u'.repeat(24), phrase: 'x' });
  assert.deepEqual([unknown.status, unknown.body.code], [409, 'Bff.ChallengeExpired']);
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  assert.strictEqual((await op(actionConfirmationOperations.verify, { originalRequestId: id })).body.code, 'Bff.InvalidInput', 'a phrase is needed');
  assert.strictEqual((await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: '  ' })).body.code, 'Bff.InvalidInput');
  const second = newId();
  await op('/projects/delete', { id: projectId }, del(second));
  assert.strictEqual((await op(actionConfirmationOperations.verify, { originalRequestId: second, phrase: 'x' })).body.code, 'Bff.InvalidInput', 'no phrase is asked');
  assert.deepEqual(upstream(calls()), [`DELETE /projects/${projectId}`, `DELETE /projects/${projectId}`]);
});

test('a phrase mismatch answers its attempts left and leaves the held proof unspent', async () => {
  const { op, withContext, requests } = setup({
    'GET /auth/identity/state': states(10),
    [`DELETE /projects/${projectId}`]: [challenge()],
    'POST /auth/identity/action-confirmations/verify': [
      tasselliErrorResponse('Authentication.ActionPhraseMismatch', { status: 400, error: { attemptsLeft: 4 } }),
      tasselliErrorResponse('Authentication.ActionConfirmationLimit', { status: 429, retryAfterSeconds: 30 }),
      verified(),
    ],
  });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') };
  });
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  const wrong = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'nope' });
  assert.deepEqual([wrong.status, wrong.body.code, wrong.body.params], [400, 'Authentication.ActionPhraseMismatch', { attemptsLeft: 4 }]);
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.stepUp?.used]), ['proof-1', false], 'the proof was not read by the host');
  const cooling = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'nope' });
  assert.deepEqual([cooling.status, cooling.body.code], [429, 'Authentication.ActionConfirmationLimit']);
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.stepUp?.used]), ['proof-1', false]);
  const ok = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  assert.strictEqual(ok.status, 200);
  const sends = requests.filter((request) => request.url.endsWith('/verify')).map((request) => request.headers.get('x-tasselli-step-up'));
  assert.deepEqual(sends, ['proof-1', 'proof-1', 'proof-1']);
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.stepUp?.used]), ['proof-1', true], 'spent by the one that passed');
});

test('an assurance the host finds unmet answers as a step-up, and the challenge stays held', async () => {
  const { op, withContext } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [challenge({ assurance: { level: 'multiFactor', maximumAgeSeconds: 300 }, methods: ['totp'] })],
    'POST /auth/identity/action-confirmations/verify': [tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 })],
  });
  await withContext(signedIn);
  const id = newId();
  const first = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual(first.body.challenge.assurance, { level: 'multiFactor', maximumAgeSeconds: 300 });
  assert.deepEqual(first.body.challenge.methods, ['totp']);
  const answer = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.StepUpRequired']);
  assert.lengthOf((await withContext((context) => context.actionChallenges))!, 1);
});

test('a challenge leaves out a method the Kit does not speak, such as a device key, and keeps the others', async () => {
  const { op, withContext } = setup({
    'GET /auth/identity/state': states(3),
    [`DELETE /projects/${projectId}`]: [challenge({ assurance: { level: 'multiFactor', maximumAgeSeconds: 300 }, methods: ['passkey', 'deviceKey', 'totp'] })],
  });
  await withContext(signedIn);
  const answer = await op('/projects/delete', { id: projectId }, del(newId()));
  assert.deepEqual([answer.status, answer.body.code], [403, 'Bff.ActionConfirmationRequired']);
  assert.deepEqual(answer.body.challenge.methods, ['passkey', 'totp']);
  assert.lengthOf((await withContext((context) => context.actionChallenges))!, 1);
});

test('an expired or locked challenge ends the held write', async () => {
  const { op, withContext } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [challenge()],
    'POST /auth/identity/action-confirmations/verify': [tasselliErrorResponse('Authentication.ActionChallengeExpired', { status: 409 })],
  });
  await withContext(signedIn);
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  const answer = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  assert.deepEqual([answer.status, answer.body.code], [409, 'Authentication.ActionChallengeExpired']);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
});

test('a ticket of another challenge is the host\'s fault and is not held', async () => {
  const { op, withContext } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [challenge()],
    'POST /auth/identity/action-confirmations/verify': [verified(`${'z'.repeat(22)}.${'k'.repeat(43)}`)],
  });
  await withContext(signedIn);
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  const answer = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  assert.deepEqual([answer.status, answer.body.code], [502, 'Bff.InvalidBackendResponse']);
  assert.isUndefined((await withContext((context) => context.actionChallenges))![0]!.ticket);
});

// The whole round trip up to the repeated write: returns what the repeat needs.
async function challenged(extra: Record<string, Handler[]> = {}, members: Record<string, unknown> = {}) {
  const harness = setup({
    'GET /auth/identity/state': states(24),
    [`DELETE /projects/${projectId}`]: [challenge(members), ...((extra[`DELETE /projects/${projectId}`] as Handler[] | undefined) ?? [])],
    'POST /auth/identity/action-confirmations/verify': [verified(), verified(), verified(), verified()],
    ...Object.fromEntries(Object.entries(extra).filter(([key]) => key !== `DELETE /projects/${projectId}`)),
  });
  await harness.withContext(signedIn);
  const id = newId();
  await harness.op('/projects/delete', { id: projectId }, del(id));
  await harness.op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  return { ...harness, id };
}

test('an account change proof the BFF holds goes with neither the confirmable write nor its verification, and stays held', async () => {
  const { op, withContext, requests } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [challenge(), new Response(null, { status: 204 })],
    'POST /auth/identity/action-confirmations/verify': [verified()],
  });
  await withContext((context) => {
    signedIn(context);
    context.stepUp = { token: 'change-proof', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t'), purpose: 'accountChange' };
  });
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  assert.strictEqual((await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'billing api' })).status, 200);
  assert.strictEqual((await op('/projects/delete', { id: projectId }, del(id))).status, 200);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE' || request.url.endsWith('/verify')), 3);
  for (const request of requests) assert.isNull(request.headers.get('x-tasselli-step-up'), request.url);
  assert.deepEqual(await withContext((context) => [context.stepUp?.token, context.stepUp?.used]), ['change-proof', undefined]);
});

test('the repeated write carries the ticket and the minted key once, and the held write ends with its success', async () => {
  const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [new Response(null, { status: 204 })] });
  const key = requests.find((request) => request.method === 'DELETE')!.headers.get('idempotency-key');
  const answer = await op('/projects/delete', { id: projectId }, del(id));
  assert.strictEqual(answer.status, 200);
  const deletes = requests.filter((request) => request.method === 'DELETE');
  assert.lengthOf(deletes, 2);
  assert.strictEqual(deletes[1]!.headers.get('x-tasselli-action-ticket'), ticket);
  assert.strictEqual(deletes[1]!.headers.get('idempotency-key'), key, 'the key of the first send');
  assert.isNull(deletes[1]!.headers.get('x-tasselli-action-expected'), 'the guard goes with a call that has no ticket');
  assert.isUndefined(await withContext((context) => context.actionChallenges));
  assert.notInclude(JSON.stringify(answer.body), ticket);
  assert.notInclude(await withContext((context) => JSON.stringify(context.receipts)), ticket);
  // The same request id again is the receipt's answer: no third send.
  const replay = await op('/projects/delete', { id: projectId }, del(id));
  assert.strictEqual(replay.status, 200);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 2);
});

test('a repeat with another body or method under the held request id is refused and sends nothing', async () => {
  const { op, withContext, requests, id } = await challenged();
  const other = '1f8fad5b-d9cb-469f-a165-70867728950e';
  const body = await op('/projects/delete', { id: other }, del(id));
  assert.deepEqual([body.status, body.body.code], [409, 'Bff.RequestConflict']);
  const method = await op('/projects/delete', { id: projectId }, { requestId: id, method: 'POST', headers: asked });
  assert.deepEqual([method.status, method.body.code], [409, 'Bff.RequestConflict']);
  const operation = await op('/projects/rename', { id: projectId, name: 'x' }, { requestId: id, headers: asked });
  assert.deepEqual([operation.status, operation.body.code], [409, 'Bff.RequestConflict']);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 1, 'the ticket was never offered');
  assert.strictEqual((await withContext((context) => context.actionChallenges))![0]!.ticket?.value, ticket, 'and is still held');
});

test('a ticket that lapsed is not sent: the write goes without one and the host challenges again', async () => {
  const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [challenge({ reason: 'required' })] });
  await withContext((context) => void (context.actionChallenges![0]!.ticket!.expiresAt = Date.now() - 1));
  const answer = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([answer.status, answer.body.code, answer.body.challenge.reason], [403, 'Bff.ActionConfirmationRequired', 'required']);
  const sent = requests.filter((request) => request.method === 'DELETE')[1]!;
  assert.isNull(sent.headers.get('x-tasselli-action-ticket'));
  assert.strictEqual(sent.headers.get('x-tasselli-action-expected'), '1');
});

test('a fresh challenge on a resume is shown twice, then it is a loop and the held write ends', async () => {
  const again = (reason: string) => challenge({ reason });
  const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [again('changed'), again('stale'), again('expired')] });
  const verify = () => op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  const first = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([first.body.code, first.body.challenge.reason], ['Bff.ActionConfirmationRequired', 'changed']);
  await verify();
  const second = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([second.body.code, second.body.challenge.reason], ['Bff.ActionConfirmationRequired', 'stale']);
  await verify();
  const third = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([third.status, third.body.code], [409, 'Bff.ConfirmationLoop']);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 4);
});

test('a challenge that is not about a ticket does not count toward the loop', async () => {
  const { op, id } = await challenged({ [`DELETE /projects/${projectId}`]: [challenge({ reason: 'changed' }), challenge({ reason: 'required' }), challenge({ reason: 'changed' }), challenge({ reason: 'changed' })] });
  const verify = () => op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  assert.strictEqual((await op('/projects/delete', { id: projectId }, del(id))).body.challenge.reason, 'changed');
  // No ticket is held now (it went out): a repeat goes without one and gets a required challenge, which resets the count.
  assert.strictEqual((await op('/projects/delete', { id: projectId }, del(id))).body.challenge.reason, 'required');
  await verify();
  assert.strictEqual((await op('/projects/delete', { id: projectId }, del(id))).body.challenge.reason, 'changed');
  await verify();
  assert.strictEqual((await op('/projects/delete', { id: projectId }, del(id))).body.challenge.reason, 'changed');
});

test('a ticket the host finds already used is a committed write, answered as such and held no longer', async () => {
  const { op, withContext, id } = await challenged({
    [`DELETE /projects/${projectId}`]: [tasselliErrorResponse('Authentication.ActionAlreadyCompleted', { status: 409, type: 4, error: { confirmationId: challengeId, consumedAt: in5() } })],
  });
  const answer = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.ActionAlreadyCompleted']);
  assert.notInclude(JSON.stringify(answer.body), challengeId);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
});

test('a lost answer stays unknown: the same request id is never sent again, ticket or not', async () => {
  const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [new Response(null, { status: 503 })] });
  const lost = await op('/projects/delete', { id: projectId }, del(id));
  assert.strictEqual(lost.status, 503);
  const again = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 2);
  assert.isUndefined(await withContext((context) => context.actionChallenges), 'the ticket went out once and is gone');
});

test('a refusal after the ticket went out ends the held write, whatever it is', async () => {
  for (const [code, status] of [['Authentication.ActionChallengeExpired', 409], ['Authentication.InvalidInput', 400], ['Authentication.Forbidden', 403]] as const) {
    const { op, withContext, id } = await challenged({ [`DELETE /projects/${projectId}`]: [tasselliErrorResponse(code, { status })] });
    const answer = await op('/projects/delete', { id: projectId }, del(id));
    assert.deepEqual([answer.status, answer.body.code], [status, code]);
    assert.isUndefined(await withContext((context) => context.actionChallenges), code);
  }
});

const policyRefusals = [['Authentication.AccessDenied', 403], ['Authentication.AccessPolicyUnavailable', 503]] as const;

test('a write the access policy refuses before the endpoint keeps its ticket, and its resume finishes it with no new confirmation', async () => {
  for (const [code, status] of policyRefusals) {
    const flat = () => tasselliSessionErrorResponse(code, { status });
    const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [flat(), flat(), new Response(null, { status: 204 })] });
    const until = await withContext((context) => context.actionChallenges![0]!.ticket!.expiresAt);
    const resumeId = newId();
    const resume = () => op('/projects/delete/resume', { originalRequestId: id }, { requestId: resumeId });
    for (const refused of [await op('/projects/delete', { id: projectId }, del(id)), await resume()]) {
      assert.deepEqual([refused.status, refused.body.code], [status, code]);
      assert.deepEqual(await withContext((context) => context.actionChallenges![0]!.ticket), { value: ticket, expiresAt: until, resumeOnly: true }, 'within its own lifetime');
    }
    // The same request id again, as a page repeats a 503.
    assert.strictEqual((await resume()).status, 200, code);
    const sent = requests.filter((request) => request.method === 'DELETE').map((request) => request.headers.get('x-tasselli-action-ticket'));
    assert.deepEqual(sent, [null, ticket, ticket, ticket]);
    assert.isUndefined(await withContext((context) => context.actionChallenges));
  }
});

test('a write whose ticket the host may have read stays held without it: the resume is challenged again', async () => {
  // The envelope, and a body of the host's own writer: both also follow the lookup of the ticket.
  const own = (code: string, status: number) => Response.json({ type: 'about:blank', status, code, traceId: 'a'.repeat(32) }, { status });
  for (const [code, status, answer] of policyRefusals.flatMap(([code, status]) => [[code, status, tasselliErrorResponse(code, { status })], [code, status, own(code, status)]] as const)) {
    const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [answer, challenge()] });
    const refused = await op('/projects/delete', { id: projectId }, del(id));
    assert.deepEqual([refused.status, refused.body.code], [status, code]);
    const held = (await withContext((context) => context.actionChallenges))!;
    assert.deepEqual([held.length, held[0]!.requestId, held[0]!.ticket], [1, id, undefined], code);
    const again = await op('/projects/delete/resume', { originalRequestId: id });
    assert.deepEqual([again.body.code, again.body.challenge.originalRequestId], ['Bff.ActionConfirmationRequired', id]);
    const sent = requests.filter((request) => request.method === 'DELETE').map((request) => request.headers.get('x-tasselli-action-ticket'));
    assert.deepEqual(sent, [null, ticket, null], 'the ticket went out once');
  }
});

test('a refusal of the refresh before the send keeps the ticket: the write never went out', async () => {
  const { op, withContext, requests, id } = await challenged({
    [`DELETE /projects/${projectId}`]: [new Response(null, { status: 204 })],
    'POST /auth/session/browser/refresh': [tasselliSessionErrorResponse('Authentication.AccessPolicyUnavailable', { status: 503 })],
  });
  const age = (leftMs: number) => withContext((context) => void (context.cookies[`${prefix}access`]!.expiresAt = Date.now() + leftMs));
  await age(10_000);
  const resumeId = newId();
  const resume = () => op('/projects/delete/resume', { originalRequestId: id }, { requestId: resumeId });
  assert.deepEqual([(await resume()).body.code], ['Authentication.AccessPolicyUnavailable']);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 1, 'the challenged send only');
  await age(300_000);
  assert.strictEqual((await resume()).status, 200, 'the same request id again');
  assert.strictEqual(requests.filter((request) => request.method === 'DELETE')[1]!.headers.get('x-tasselli-action-ticket'), ticket);
});

test('a page that sends a refused write again without its resume is asked again: the ticket still held never runs it', async () => {
  // A dialog the person closed and opened again: it sends the write for its challenge, with the page's own key or without.
  const keyed: Record<string, CeremonyEntry> = {
    '/projects/delete': { ...confirmable['/projects/delete']!, fields: { id: dropRule, key: field.idempotencyKey() } },
  };
  for (const [code, status] of policyRefusals) {
    for (const withKey of [false, true]) {
      const { op, withContext, requests } = setup(
        {
          'GET /auth/identity/state': states(12),
          [`DELETE /projects/${projectId}`]: [challenge(), tasselliSessionErrorResponse(code, { status }), challenge()],
          'POST /auth/identity/action-confirmations/verify': [verified()],
        },
        withKey ? { table: ceremonyTable({ enable: [], entries: { ...actionConfirmation(), ...keyed } }) } : {},
      );
      await withContext(signedIn);
      const id = newId();
      const write = () => op('/projects/delete', { id: projectId, ...(withKey ? { key: 'page-key-0000000001' } : {}) }, del(id));
      await write();
      await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
      assert.deepEqual([(await write()).body.code], [code]);
      const again = await write();
      assert.deepEqual([again.status, again.body.code], [403, 'Bff.ActionConfirmationRequired'], `${code}, page key: ${withKey}`);
      const sent = requests.filter((request) => request.method === 'DELETE').map((request) => request.headers.get('x-tasselli-action-ticket'));
      assert.deepEqual(sent, [null, ticket, null]);
    }
  }
});

test('a CSRF rejection on the repeated write never sends the ticket again, and the person confirms again', async () => {
  const { op, withContext, requests, id } = await challenged({
    [`DELETE /projects/${projectId}`]: [tasselliErrorResponse('Authentication.CsrfRejected', { status: 403 })],
    'GET /auth/session/browser/context': [contextAnswer()],
  });
  const answer = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([answer.status, answer.body.code], [409, 'Bff.ChallengeExpired']);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE' && request.headers.get('x-tasselli-action-ticket') !== null), 1, 'at most once');
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 2, 'and no repeat of the write');
  assert.isUndefined(await withContext((context) => context.actionChallenges));
});

test('a CSRF rejection on a first call with no ticket is recovered with the guard sent again', async () => {
  const { op, withContext, requests } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [tasselliErrorResponse('Authentication.CsrfRejected', { status: 403 }), challenge()],
    'GET /auth/session/browser/context': [contextAnswer()],
  });
  await withContext(signedIn);
  const answer = await op('/projects/delete', { id: projectId }, del(newId()));
  assert.strictEqual(answer.body.code, 'Bff.ActionConfirmationRequired');
  const sent = requests.filter((request) => request.method === 'DELETE');
  assert.deepEqual(sent.map((request) => request.headers.get('x-tasselli-action-expected')), ['1', '1']);
  assert.strictEqual(sent[0]!.headers.get('idempotency-key'), sent[1]!.headers.get('idempotency-key'));
});

test('the held write is sent again from its held body, with a ticket or without one', async () => {
  const { op, withContext, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [new Response(null, { status: 204 })] });
  const resumed = await op('/projects/delete/resume', { originalRequestId: id });
  assert.strictEqual(resumed.status, 200);
  const sent = requests.filter((request) => request.method === 'DELETE');
  assert.strictEqual(sent[1]!.url.endsWith(`/projects/${projectId}`), true, 'the held path and fields');
  assert.strictEqual(sent[1]!.headers.get('x-tasselli-action-ticket'), ticket);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
  const gone = await op('/projects/delete/resume', { originalRequestId: id });
  assert.deepEqual([gone.status, gone.body.code], [409, 'Bff.ChallengeExpired']);
});

test('a resume settles the write it finished: its own request id is replayed, never sent or confirmed again', async () => {
  const { op, requests, id } = await challenged({ [`DELETE /projects/${projectId}`]: [new Response(null, { status: 204 })] });
  assert.strictEqual((await op('/projects/delete/resume', { originalRequestId: id })).status, 200);
  const again = await op('/projects/delete', { id: projectId }, del(id));
  assert.deepEqual([again.status, again.body.state.status], [200, 'authenticated']);
  const changed = await op('/projects/delete', { id: projectId.replace(/^./, 'f') }, del(id));
  assert.deepEqual([changed.status, changed.body.code], [409, 'Bff.RequestConflict']);
  assert.lengthOf(requests.filter((request) => request.method === 'DELETE'), 2, 'the challenged send and the resume');
});

test('a resume with no ticket yet answers the host\'s fresh challenge for the same request id', async () => {
  const { op, withContext, requests } = setup({
    'GET /auth/identity/state': states(8),
    [`DELETE /projects/${projectId}`]: [challenge(), challenge()],
  });
  await withContext(signedIn);
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  const first = requests.find((request) => request.method === 'DELETE')!.headers.get('idempotency-key');
  const resumed = await op('/projects/delete/resume', { originalRequestId: id });
  assert.deepEqual([resumed.status, resumed.body.code, resumed.body.challenge.originalRequestId], [403, 'Bff.ActionConfirmationRequired', id]);
  assert.strictEqual(requests.filter((request) => request.method === 'DELETE')[1]!.headers.get('idempotency-key'), first, 'the same key');
  assert.lengthOf((await withContext((context) => context.actionChallenges))!, 1);
});

test('a resume names a held write of this binding only', async () => {
  const { op, withContext } = await challenged();
  const other = await op('/projects/delete/resume', { originalRequestId: 'z'.repeat(24) });
  assert.deepEqual([other.status, other.body.code], [409, 'Bff.ChallengeExpired']);
  await withContext((context) => void (context.actionChallenges![0]!.binding = 'another-binding'));
  const id = (await withContext((context) => context.actionChallenges![0]!.requestId))!;
  const moved = await op('/projects/delete/resume', { originalRequestId: id });
  assert.deepEqual([moved.status, moved.body.code], [409, 'Bff.BindingChanged']);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
});

test('at most four writes are held per binding, the oldest dropped', async () => {
  const { op, withContext } = setup({ 'GET /auth/identity/state': states(24), [`DELETE /projects/${projectId}`]: Array.from({ length: 5 }, () => challenge()) });
  await withContext(signedIn);
  const ids = Array.from({ length: 5 }, () => newId());
  for (const id of ids) await op('/projects/delete', { id: projectId }, del(id));
  const held = (await withContext((context) => context.actionChallenges!.map((item) => item.requestId)))!;
  assert.deepEqual(held, ids.slice(1));
});

test('a held write lapses with its challenge', async () => {
  const { op, withContext } = setup({ 'GET /auth/identity/state': states(8), [`DELETE /projects/${projectId}`]: [challenge()] });
  await withContext(signedIn);
  const id = newId();
  await op('/projects/delete', { id: projectId }, del(id));
  await withContext((context) => void (context.actionChallenges![0]!.expiresAt = Date.now() - 1));
  const verify = await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  assert.deepEqual([verify.status, verify.body.code], [409, 'Bff.ChallengeExpired']);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
});

test('a confirmable write with a body sends it as it does any write, and answers the entry\'s own members', async () => {
  const { op, withContext, requests } = setup({
    'GET /auth/identity/state': states(12),
    [`POST /projects/${projectId}/rename`]: [challenge({ action: 'project.rename' }), tasselliSuccessResponse({ name: 'New', hidden: 1 })],
    'POST /auth/identity/action-confirmations/verify': [verified()],
  });
  await withContext(signedIn);
  const id = newId();
  const first = await op('/projects/rename', { id: projectId, name: 'New' }, { requestId: id, headers: asked });
  assert.strictEqual(first.body.challenge.action, 'project.rename');
  await op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  const done = await op('/projects/rename', { id: projectId, name: 'New' }, { requestId: id });
  assert.deepEqual(done.body.value, { name: 'New' });
  const sent = requests.filter((request) => request.url.endsWith('/rename'));
  assert.deepEqual(await json(sent[1]!), { name: 'New' });
  assert.strictEqual(sent[1]!.headers.get('x-tasselli-action-ticket'), ticket);
});

// ---------------------------------------------------------------------------------------------------------------------
// A confirmed write whose answer carries a secret (`oneTime`)

const secret = 'key_live_9f8e7d6c5b4a';
const rotation: CeremonyEntry = { kind: 'write', access: 'session', method: 'POST', path: '/keys/{id}/rotate', fields: { id: dropRule }, confirm: true, oneTime: true, answer: ['secret'] };
const keys = (extra: Partial<CeremonyEntry> = {}) => ceremonyTable({ enable: [], entries: { ...actionConfirmation(), '/keys/rotate': { ...rotation, ...extra } } });
const rotate = `POST /keys/${projectId}/rotate`;
const issued = () => tasselliSuccessResponse({ secret, internal: 'not for the browser' });

// Challenged and verified, with the answers of the sends that follow.
async function confirmedRotation(answers: Handler[], extra: Partial<CeremonyEntry> = {}) {
  const harness = setup({ 'GET /auth/identity/state': states(24), [rotate]: [challenge({ action: 'key.rotate' }), ...answers], 'POST /auth/identity/action-confirmations/verify': [verified()] }, { table: keys(extra) });
  await harness.withContext(signedIn);
  const id = newId();
  const first = await harness.op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked });
  assert.strictEqual(first.body.code, 'Bff.ActionConfirmationRequired');
  await harness.op(actionConfirmationOperations.verify, { originalRequestId: id, phrase: 'Billing API' });
  const sends = () => harness.calls().filter((call) => call === rotate).length;
  return { ...harness, id, sends };
}

test('the secret of a confirmed one-time write is delivered once: never stored, never repeated', async () => {
  const { op, withContext, id, sends } = await confirmedRotation([issued()]);
  const done = await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked });
  assert.deepEqual([done.status, done.body.value, done.body.state.status], [200, { secret }, 'authenticated']);
  assert.strictEqual(done.response.headers.get('cache-control'), 'private, no-store');
  assert.notInclude(await withContext((context) => JSON.stringify(context)), secret, 'nothing of the answer is kept');
  const receipt = await withContext((context) => context.receipts!.find((item) => item.id === id)!);
  assert.deepEqual([receipt.outcome, Object.hasOwn(receipt, 'value')], ['once', false]);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
  const again = await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked });
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered']);
  assert.notInclude(JSON.stringify(again.body), secret);
  assert.strictEqual(sends(), 2, 'the challenged send and the confirmed one');
});

test('the resume of a one-time write delivers the secret once too', async () => {
  const { op, withContext, id, sends } = await confirmedRotation([issued()]);
  const resumeId = newId();
  const done = await op('/keys/rotate/resume', { originalRequestId: id }, { requestId: resumeId });
  assert.deepEqual([done.status, done.body.value], [200, { secret }]);
  assert.notInclude(await withContext((context) => JSON.stringify(context)), secret);
  const again = await op('/keys/rotate/resume', { originalRequestId: id }, { requestId: resumeId });
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered']);
  const original = await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked });
  assert.deepEqual([original.status, original.body.code], [409, 'Bff.OneTimeResponseAlreadyDelivered'], 'one confirmation never rotates twice');
  assert.strictEqual(sends(), 2);
});

test('a host that does not challenge answers the secret of a one-time write once', async () => {
  const { op, withContext, calls } = setup({ 'GET /auth/identity/state': states(6), [rotate]: [issued()] }, { table: keys() });
  await withContext(signedIn);
  const id = newId();
  assert.deepEqual((await op('/keys/rotate', { id: projectId }, { requestId: id })).body.value, { secret });
  assert.strictEqual((await op('/keys/rotate', { id: projectId }, { requestId: id })).body.code, 'Bff.OneTimeResponseAlreadyDelivered');
  assert.deepEqual(upstream(calls()), [rotate]);
});

test('a lost answer of a confirmed one-time write stays unknown and is never asked again', async () => {
  const { op, withContext, id, sends } = await confirmedRotation([new Response(null, { status: 503 })]);
  assert.strictEqual((await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked })).status, 503);
  const again = await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked });
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.OutcomeUnknown']);
  assert.strictEqual(sends(), 2);
  assert.isUndefined(await withContext((context) => context.actionChallenges), 'the ticket went out once and is gone');
});

test('a one-time answer the entry cannot read or shape reaches neither the browser nor the log', async () => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    for (const [extra, status] of [
      [{ output: (answer: unknown) => { throw new Error(JSON.stringify(answer)); } }, 502],
      [{ shape: (reply: unknown) => { throw new Error(JSON.stringify(reply)); } }, 500],
    ] as [Partial<CeremonyEntry>, number][]) {
      const { op, withContext, id } = await confirmedRotation([issued()], extra);
      const answer = await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked });
      assert.strictEqual(answer.status, status);
      assert.notInclude(JSON.stringify(answer.body), secret);
      assert.notInclude(await withContext((context) => JSON.stringify(context)), secret);
      assert.strictEqual((await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked })).status, 409, 'and it is not asked again');
    }
  } finally {
    console.error = original;
  }
  assert.notInclude(lines.join('\n'), secret);
});

test('an unexpected failure of an entry leaves one line in the log', async () => {
  const lines: string[] = [];
  const { op, id } = await confirmedRotation([issued()], { shape: () => { throw new RangeError('private words'); } });
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  try {
    assert.strictEqual((await op('/keys/rotate', { id: projectId }, { requestId: id, headers: asked })).status, 500);
  } finally {
    console.error = original;
  }
  assert.lengthOf(lines, 1);
  assert.include(lines[0]!, 'RangeError');
  assert.notInclude(lines[0]!, 'private words');
});

test('a stateless one-time write answers its secret with no state read after it, resumed or not', async () => {
  for (const path of ['/keys/rotate', '/keys/rotate/resume']) {
    const { op, id, calls } = await confirmedRotation([issued()], { stateless: true });
    const before = calls().length;
    const resumed = path.endsWith('/resume');
    const done = await op(path, resumed ? { originalRequestId: id } : { id: projectId }, { requestId: resumed ? newId() : id });
    assert.deepEqual([done.status, done.body], [200, { state: null, value: { secret } }], path);
    assert.deepEqual(calls().slice(before), [rotate], path);
  }
});

test('the resume of a confirm entry is one-time only when its write is', () => {
  const resumeOf = (extra: Partial<CeremonyEntry>) => keys(extra).entries['/keys/rotate/resume']!;
  assert.deepEqual([resumeOf({}).oneTime, resumeOf({}).stateless, resumeOf({ stateless: true }).stateless], [true, undefined, true]);
  assert.notProperty(resumeOf({ oneTime: undefined }), 'oneTime');
  assert.notProperty(table().entries['/projects/rename/resume']!, 'oneTime');
});

test('the table refuses a confirm entry that sends a step-up, a proof or a retry, and one without the verification entry', () => {
  const base = { kind: 'write', access: 'session', method: 'POST', path: '/x', fields: {}, confirm: true } as const;
  const make = (extra: Partial<CeremonyEntry>) => () => ceremonyTable({ enable: [], entries: { ...actionConfirmation(), '/x': { ...base, ...extra } as CeremonyEntry } });
  for (const [label, extra] of [
    ['stepUp', { stepUp: 'proof' }],
    ['proof', { proof: true }],
    ['retry', { retry: 'idempotent' }],
    ['uses', { uses: 'x' }],
    ['refusal', { refusal: 'Authentication.InvalidProof' }],
    ['an anonymous entry', { access: 'anonymous' }],
    ['a read', { kind: 'read', method: 'GET' }],
  ] as [string, Partial<CeremonyEntry>][]) {
    assert.throws(make(extra), TypeError, undefined, label);
  }
  assert.doesNotThrow(make({}));
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/x': base } }), /actionConfirmation\(\)/);
  assert.throws(() => ceremonyTable({ enable: [], entries: { ...actionConfirmation(), '/x': base, '/x/resume': { ...base, confirm: undefined } as CeremonyEntry } }), /already an operation/);
});

test('a confirm entry also serves its resume, and its route is confirmable', () => {
  const tbl = table();
  assert.deepEqual(Object.keys(tbl.entries).sort(), ['/action-confirmations/verify', '/projects/delete', '/projects/delete/resume', '/projects/rename', '/projects/rename/resume']);
  const resume = tbl.entries['/projects/delete/resume']!;
  assert.deepEqual([resume.resumes, resume.method, Object.keys(resume.fields)], ['/projects/delete', 'POST', ['originalRequestId']]);
  const routes = tbl.routes.filter((route) => route.confirmable);
  assert.deepEqual(routes.map((route) => route.method).sort(), ['DELETE', 'POST']);
  assert.notInclude(tbl.routes.map((route) => route.path.source).join('\n'), 'resume');
});

test('the verification entry is only the one the table builds', () => {
  const base = actionConfirmation()['/action-confirmations/verify']!;
  const bad = { ...base, stepUp: undefined } as CeremonyEntry;
  assert.throws(() => ceremonyTable({ enable: [], entries: { '/action-confirmations/verify': bad } }), TypeError);
});
