import { assert, test } from 'vitest';
import { ceremonyTable, createCeremonies, field, type CeremonyEntry, type CeremonyTable, type FieldRule } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import { createContextLayer, type KitContext } from './context.ts';
import { createElevation } from './elevation.ts';
import { createSession } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliCookie, tasselliSessionContext, tasselliSessionResponse, tasselliSuccessResponse } from './testing.ts';

// What a product write of the table may take from the page beside plain fields: a list of texts.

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
const tableOf = (entry: Partial<CeremonyEntry> = {}, more: Record<string, CeremonyEntry> = {}) => ceremonyTable({ enable: [], entries: { ...more, '/orders/save': { ...base, ...entry } } });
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
