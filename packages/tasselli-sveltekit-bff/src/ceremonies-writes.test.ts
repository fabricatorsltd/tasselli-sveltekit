import { assert, test } from 'vitest';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable, createCeremonies, field, type CeremonyEntry, type CeremonyTable, type FieldRule } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliCookie, tasselliErrorResponse, tasselliSessionContext, tasselliSessionResponse, tasselliSuccessResponse } from './testing.ts';

// What a product write of the table may take from the page beside plain fields: a list of texts, and the entity tag of
// what it changes.

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.repeat(40), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.repeat(43), singleNode: 'true' }),
  { sealedContext: true },
);

type Ctx = KitContext<null>;
type Handler = Response | ((request: Request) => Response | Promise<Response>);

const prefix = '__Host-tasselli-';
const client = () => tasselliCookie(`${prefix}client`, 'binding-1', { maxAge: 30 * 86_400 });
const contextAnswer = () => tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [client()] });
const stateAnswer = () => tasselliSuccessResponse(tasselliAuthenticationState({ features: { actionConfirmation: true } }));
let counter = 0;
const newId = () => `request-${String(++counter).padStart(12, '0')}`;
const json = async (request: Request) => JSON.parse(await request.clone().text());

const orderId = '0f8fad5b-d9cb-469f-a165-70867728950e';
const idRule = field.text(36, { pattern: /^[0-9a-f-]{36}$/ });
const base: CeremonyEntry = { kind: 'write', access: 'session', method: 'POST', path: '/orders/{id}', fields: { id: idRule, note: field.text(80) }, answer: 'value' };
const tableOf = (entry: Partial<CeremonyEntry> = {}) => ceremonyTable({ enable: [], entries: { ...(entry.confirm ? actionConfirmation() : {}), '/orders/save': { ...base, ...entry } } });
const path = `/orders/${orderId}`;
const body = (extra: Record<string, unknown> = {}) => ({ id: orderId, note: 'hello', ...extra });

// Every state read is answered; any other backend call takes the next answer of its list, and none left is a failure.
function setup(routes: Record<string, Handler[]>, table: CeremonyTable) {
  const store = memoryContextStore();
  const layer = createContextLayer({ config, store });
  const fake = fakeSend(async (request) => {
    const key = `${request.method} ${new URL(request.url).pathname}`;
    if (key === 'GET /auth/identity/state') return stateAnswer();
    if (key === 'GET /auth/session/browser/context') return contextAnswer();
    const next = routes[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const session = createSession({ layer, transport: { config, send: fake.send, routes: [...table.routes] } });
  const elevation = createElevation({ session });
  const ceremonies = createCeremonies({ config, session, elevation, table });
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
    const answer = await (await send(ceremonies.getState, {})).json();
    csrf = answer.csrf;
    return answer;
  }
  async function op(operation: string, sent: unknown = {}, request: { requestId?: string; method?: string; headers?: Record<string, string> } = {}) {
    if (!csrf) await state();
    const response = await send(ceremonies.operation(operation), {
      method: request.method ?? 'POST',
      url: `https://app.example/api${operation}`,
      headers: { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': request.requestId ?? newId(), ...request.headers },
      body: JSON.stringify(sent),
    });
    const answer = await response.json();
    if (answer?.state?.csrf) csrf = answer.state.csrf;
    return { status: response.status, body: answer };
  }
  const withContext = async <T>(action: (context: Ctx) => T | Promise<T>): Promise<T> => {
    if (!id) await state();
    return layer.withContext(requestEvent({ cookies: { '__Host-app-context': id! } }), async (context) => action(context));
  };
  /** The product and confirmation calls that reached the backend; state and binding reads are left out. */
  const writes = () => fake.calls.filter((request) => request.method !== 'GET');
  return { op, state, withContext, writes };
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

async function person(routes: Record<string, Handler[]>, table: CeremonyTable) {
  const harness = setup(routes, table);
  await harness.withContext(signedIn);
  return harness;
}

// ---------------------------------------------------------------------------------------------------------------------
// A list of texts

const tagged = (rule: FieldRule, extra: Partial<CeremonyEntry> = {}) => tableOf({ fields: { id: idRule, tags: rule }, ...extra });

test('a list of texts reaches the backend as it was sent', async () => {
  const { op, writes } = await person({ [`POST ${path}`]: [tasselliSuccessResponse(null), tasselliSuccessResponse(null), tasselliSuccessResponse(null)] }, tagged(field.texts(5, { maxItems: 3, pattern: /^[a-z]+$/, optional: true })));
  assert.strictEqual((await op('/orders/save', { id: orderId, tags: ['a', 'bcdef', 'a'] })).status, 200);
  assert.strictEqual((await op('/orders/save', { id: orderId, tags: ['one'] })).status, 200);
  assert.strictEqual((await op('/orders/save', { id: orderId })).status, 200);
  assert.deepEqual(await Promise.all(writes().map(json)), [{ tags: ['a', 'bcdef', 'a'] }, { tags: ['one'] }, {}]);
});

test('a list of texts that does not fit answers InvalidInput as any other field, and nothing is sent', async () => {
  const { op, writes } = await person({}, tagged(field.texts(5, { maxItems: 3, pattern: /^[a-z]+$/ })));
  const bad: [string, unknown][] = [
    ['missing', undefined],
    ['null', null],
    ['a text', 'abc'],
    ['an object', { 0: 'a', length: 1 }],
    ['an empty list', []],
    ['too many items', ['a', 'b', 'c', 'd']],
    ['an empty item', ['a', '']],
    ['an item over its length', ['a', 'abcdef']],
    ['a number', ['a', 7]],
    ['a null item', [null]],
    ['a list inside', [['a']]],
    ['an object inside', [{ a: 'b' }]],
    ['an item off the pattern', ['a', 'B']],
  ];
  for (const [label, tags] of bad) {
    const answer = await op('/orders/save', { id: orderId, tags });
    assert.deepEqual([answer.status, answer.body.code], [400, 'Bff.InvalidInput'], label);
  }
  assert.lengthOf(writes(), 0);
});

test('an empty list needs minItems 0, and minItems is the fewest items accepted', async () => {
  const none = await person({ [`POST ${path}`]: [tasselliSuccessResponse(null)] }, tagged(field.texts(5, { maxItems: 3, minItems: 0 })));
  assert.strictEqual((await none.op('/orders/save', { id: orderId, tags: [] })).status, 200);
  assert.deepEqual(await json(none.writes()[0]!), { tags: [] });
  const two = await person({ [`POST ${path}`]: [tasselliSuccessResponse(null)] }, tagged(field.texts(5, { maxItems: 3, minItems: 2 })));
  assert.strictEqual((await two.op('/orders/save', { id: orderId, tags: ['a'] })).body.code, 'Bff.InvalidInput');
  assert.strictEqual((await two.op('/orders/save', { id: orderId, tags: ['a', 'b'] })).status, 200);
});

test('an item off the pattern answers the uniform refusal of an entry that has one, a wrong shape does not', async () => {
  const { op, writes } = await person({}, tagged(field.texts(5, { maxItems: 2, pattern: /^[a-z]+$/ }), { refusal: 'Orders.Refused' }));
  assert.strictEqual((await op('/orders/save', { id: orderId, tags: ['a', 'B'] })).body.code, 'Orders.Refused');
  assert.strictEqual((await op('/orders/save', { id: orderId, tags: ['a', 'b', 'c'] })).body.code, 'Bff.InvalidInput');
  assert.lengthOf(writes(), 0);
});

test('the bounds of a list are checked at construction, and a path parameter is never a list', () => {
  const bad: [string, FieldRule][] = [
    ['no items at all', field.texts(5, { maxItems: 0 })],
    ['a fraction', field.texts(5, { maxItems: 1.5 })],
    ['no length', field.texts(0, { maxItems: 3 })],
    ['more at least than at most', field.texts(5, { maxItems: 3, minItems: 4 })],
    ['a negative minimum', field.texts(5, { maxItems: 3, minItems: -1 })],
    ['no bounds', { type: 'texts' } as unknown as FieldRule],
    ['no maxItems', field.texts(5, {} as { maxItems: number })],
    ['a global pattern, which skips every other item', field.texts(5, { maxItems: 3, pattern: /^a$/g })],
    ['a sticky pattern', field.texts(5, { maxItems: 3, pattern: /^a$/y })],
  ];
  for (const [label, rule] of bad) assert.throws(() => tagged(rule), TypeError, /tags has an invalid rule/, label);
  assert.throws(() => tableOf({ fields: { id: field.texts(36, { maxItems: 1, pattern: /^[0-9a-f-]{36}$/ }) } }), /path parameter id/);
  assert.isTrue(Object.isFrozen(field.texts(5, { maxItems: 3 })));
});

// ---------------------------------------------------------------------------------------------------------------------
// The entity tag of what a write changes

const tag = '"v7"';
const versioned = (extra: Partial<CeremonyEntry> = {}) => tableOf({ method: 'PUT', fields: { id: idRule, note: field.text(80), etag: field.ifMatch() }, ...extra });
const put = `PUT ${path}`;
const moved = () => tasselliErrorResponse('Orders.Changed', { status: 412 });
const tags = (requests: Request[]) => requests.map((request) => request.headers.get('if-match'));

test('the tag of a write travels in If-Match, never in the body or to the input adapter', async () => {
  const seen: unknown[] = [];
  const { op, writes } = await person({ [put]: [tasselliSuccessResponse(null)] }, versioned({ input: (fields) => (seen.push(fields), { text: fields.note }) }));
  assert.strictEqual((await op('/orders/save', body({ etag: tag }))).status, 200);
  assert.deepEqual(tags(writes()), [tag]);
  assert.deepEqual(await json(writes()[0]!), { text: 'hello' });
  assert.deepEqual(seen, [{ note: 'hello' }]);
});

test('a DELETE carries its tag beside its path parameters', async () => {
  const { op, writes } = await person({ [`DELETE ${path}`]: [new Response(null, { status: 204 })] }, tableOf({ method: 'DELETE', fields: { id: idRule, etag: field.ifMatch() }, answer: undefined }));
  assert.strictEqual((await op('/orders/save', { id: orderId, etag: tag }, { method: 'DELETE' })).status, 200);
  assert.deepEqual([tags(writes()), await writes()[0]!.text()], [[tag], '']);
});

test('a missing or malformed tag answers InvalidInput and sends nothing, a held proof unspent', async () => {
  const { op, writes, withContext } = await person({}, versioned({ stepUp: 'proof' }));
  await withContext((context) => void (context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') }));
  for (const etag of [undefined, null, '', 'v7', 'W/"v7"', '*', '"a", "b"', 7, [tag]]) {
    const answer = await op('/orders/save', body({ etag }));
    assert.deepEqual([answer.status, answer.body.code], [400, 'Bff.InvalidInput'], String(etag));
  }
  assert.lengthOf(writes(), 0);
  assert.isUndefined(await withContext((context) => context.stepUp!.used));
});

test('a 412 reaches the page with its code, keeps the session and a held proof, and lets the same request id run again', async () => {
  const { op, state, writes, withContext } = await person({ [put]: [moved(), new Response(null, { status: 412 }), tasselliSuccessResponse(null)] }, versioned());
  await withContext((context) => void (context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: (context.bindingId ??= 'binding-t') }));
  const id = newId();
  const refused = await op('/orders/save', body({ etag: tag }), { requestId: id });
  assert.deepEqual([refused.status, refused.body.code, refused.body.source], [412, 'Orders.Changed', 'backend']);
  assert.strictEqual((await op('/orders/save', body({ etag: tag }), { requestId: id })).body.code, 'Backend.RequestFailed');
  assert.strictEqual((await state()).status, 'authenticated');
  assert.deepEqual(await withContext((context) => [context.receipts, context.stepUp?.used]), [[], undefined]);
  assert.strictEqual((await op('/orders/save', body({ etag: '"v8"' }), { requestId: id })).status, 200);
  assert.deepEqual(tags(writes()), [tag, tag, '"v8"']);
});

test('a repeat under one request id cannot change the tag, and a CSRF recovery sends the same one', async () => {
  const { op, writes } = await person({ [put]: [tasselliErrorResponse('Authentication.CsrfRejected', { status: 403 }), tasselliSuccessResponse(null)] }, versioned());
  const id = newId();
  assert.strictEqual((await op('/orders/save', body({ etag: tag }), { requestId: id })).status, 200);
  assert.deepEqual(tags(writes()), [tag, tag]);
  const other = await op('/orders/save', body({ etag: '"v8"' }), { requestId: id });
  assert.deepEqual([other.status, other.body.code], [409, 'Bff.RequestConflict']);
  assert.lengthOf(writes(), 2);
});

test('a lost idempotent write goes again with the same key and the same tag; without retry it stays unknown', async () => {
  const lost = () => new Response(null, { status: 503 });
  const certified = await person({ [put]: [lost(), tasselliSuccessResponse({ saved: 1 })] }, versioned({ retry: 'idempotent' }));
  const id = newId();
  assert.strictEqual((await certified.op('/orders/save', body({ etag: tag }), { requestId: id })).status, 503);
  assert.deepEqual((await certified.op('/orders/save', body({ etag: tag }), { requestId: id })).body.value, { saved: 1 });
  assert.deepEqual(tags(certified.writes()), [tag, tag]);
  const sentKeys = certified.writes().map((request) => request.headers.get('idempotency-key'));
  assert.deepEqual([sentKeys[0] === sentKeys[1], sentKeys[0] === null], [true, false]);
  const plain = await person({ [put]: [lost()] }, versioned());
  await plain.op('/orders/save', body({ etag: tag }), { requestId: id });
  assert.strictEqual((await plain.op('/orders/save', body({ etag: tag }), { requestId: id })).body.code, 'Bff.OutcomeUnknown');
  assert.lengthOf(plain.writes(), 1);
});

const challengeId = 'c'.repeat(22);
const ticketOf = (letter: string) => `${challengeId}.${letter.repeat(43)}`;
const in5 = () => new Date(Date.now() + 300_000).toISOString();
const challenge = () =>
  tasselliErrorResponse('Authentication.ActionConfirmationRequired', {
    status: 403,
    type: 5,
    error: { challengeId, action: 'order.save', reason: 'required', resource: { kind: 'order', displayName: 'Order 7' }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: in5() },
  });
const verifyPath = 'POST /auth/identity/action-confirmations/verify';
const verified = (letter = 'k') => tasselliSuccessResponse({ ticket: ticketOf(letter), expiresAt: in5() });
const asked = { 'x-app-action-expected': '1' };
const toHost = (requests: Request[]) => requests.filter((request) => !request.url.endsWith('/verify'));
const tickets = (requests: Request[]) => toHost(requests).map((request) => request.headers.get('x-tasselli-action-ticket'));

test('a held confirmable write goes again with the tag it was held with, repeated or resumed', async () => {
  const table = versioned({ confirm: true });
  for (const resumed of [false, true]) {
    const { op, writes } = await person({ [put]: [challenge(), tasselliSuccessResponse(null)], [verifyPath]: [verified()] }, table);
    const id = newId();
    assert.strictEqual((await op('/orders/save', body({ etag: tag }), { requestId: id, headers: asked })).body.code, 'Bff.ActionConfirmationRequired');
    assert.strictEqual((await op(actionConfirmationOperations.verify, { originalRequestId: id })).status, 200);
    const changed = await op('/orders/save', body({ etag: '"v8"' }), { requestId: id, headers: asked });
    assert.deepEqual([changed.status, changed.body.code], [409, 'Bff.RequestConflict'], 'another tag is another write');
    const done = resumed ? await op('/orders/save/resume', { originalRequestId: id }) : await op('/orders/save', body({ etag: tag }), { requestId: id, headers: asked });
    assert.strictEqual(done.status, 200);
    assert.deepEqual([tags(toHost(writes())), tickets(writes())], [[tag, tag], [null, ticketOf('k')]]);
    assert.deepEqual(await json(toHost(writes())[1]!), { note: 'hello' });
  }
});

test('a 412 to a confirmed write ends the held write, and its ticket is not sent again', async () => {
  const table = versioned({ confirm: true });
  const { op, writes, withContext } = await person({ [put]: [challenge(), moved(), challenge()], [verifyPath]: [verified()] }, table);
  const id = newId();
  const save = () => op('/orders/save', body({ etag: tag }), { requestId: id, headers: asked });
  await save();
  await op(actionConfirmationOperations.verify, { originalRequestId: id });
  const refused = await save();
  assert.deepEqual([refused.status, refused.body.code], [412, 'Orders.Changed']);
  assert.isUndefined(await withContext((context) => context.actionChallenges));
  assert.strictEqual((await save()).body.code, 'Bff.ActionConfirmationRequired', 'a new confirmation, not the old ticket');
  assert.deepEqual(tickets(writes()), [null, ticketOf('k'), null]);
});

test('the tag belongs to a signed-in product write, once, and only then is its route conditional', () => {
  assert.deepEqual(versioned().routes.map((route) => route.conditional), [true]);
  assert.notProperty(tableOf().routes[0]!, 'conditional');
  const bad: [string, Partial<CeremonyEntry>][] = [
    ['two tags', { fields: { id: idRule, a: field.ifMatch(), b: field.ifMatch() } }],
    ['anonymous', { access: 'anonymous' }],
    ['a start', { kind: 'start', holds: 'x', answer: undefined }],
    ['a read', { kind: 'read', method: 'GET' }],
    ['a proof answer', { proof: true, answer: undefined }],
    ['a completion', { uses: 'x' }],
    ['an account change', { accountChange: true }],
    ['the end of the session', { endsSession: 'securityResetFinished' }],
  ];
  for (const [label, extra] of bad) assert.throws(() => versioned(extra), TypeError, undefined, label);
  assert.throws(() => tableOf({ fields: { id: field.ifMatch() } }), /path parameter id/);
});
