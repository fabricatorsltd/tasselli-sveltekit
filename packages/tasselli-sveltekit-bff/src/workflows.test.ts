import { afterEach, assert, test } from 'vitest';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable } from './ceremonies.ts';
import { defineBffConfig } from './config.ts';
import type { KitContext } from './context.ts';
import { elevation } from './elevation.ts';
import { createBff, type Bff } from './index.ts';
import { fakeSend, memoryContextStore, requestEvent, tasselliAuthenticationState, tasselliErrorResponse, tasselliSuccessResponse, type TestRequestEvent } from './testing.ts';
import { createWorkflows, workflowRoutes, type WorkflowsOptions } from './workflows.ts';

const config = defineBffConfig(
  () => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/app', stateKey: 'q'.padEnd(43, '01234'), singleNode: 'true' }),
  { sealedContext: true },
);

const prefix = '__Host-tasselli-';
const id = '6f9619ff-8b86-4011-b42d-00c04fd430c8';
const at = `/workflows/workflows/${id}`;
const q = '?scope=company%3A42';
type Handler = Response | ((request: Request) => Response | Promise<Response>);
type Product = { scope?: string };

function setup(routes: Record<string, Handler[]> = {}, options: Partial<WorkflowsOptions<Product>> = {}, ceremonies = ceremonyTable({ enable: [], entries: { ...actionConfirmation() } })) {
  const fake = fakeSend(async (request) => {
    const url = new URL(request.url);
    const route = `${request.method} ${url.pathname}${url.search}`;
    const next = routes[route]?.shift();
    if (!next) throw new Error(`unexpected ${route}`);
    return typeof next === 'function' ? next(request) : next;
  });
  const bff = createBff<Product>({ config, store: memoryContextStore(), send: fake.send, routes: workflowRoutes(), ceremonies, product: { initial: () => ({ scope: 'company:42' }), validate: (value) => value as Product } });
  return { bff, fake, workflows: createWorkflows(bff, { scope: (_event, context) => context.product.scope, ...options }) };
}

function signedIn(context: KitContext<Product>) {
  context.cookies = {
    [`${prefix}access`]: { value: 'a1', expiresAt: Date.now() + 300_000, path: '/' },
    [`${prefix}refresh`]: { value: 'r1', expiresAt: Date.now() + 86_400_000, path: '/' },
    [`${prefix}client`]: { value: 'binding-1', expiresAt: Date.now() + 30 * 86_400_000, path: '/' },
  };
  context.backendCsrf = 'csrf-1';
  context.backendCsrfAt = Date.now();
}

async function browser(bff: Bff<Product>, jar: (context: KitContext<Product>) => void = signedIn) {
  const event = requestEvent({ url: 'https://app.example/api/x', method: 'POST' });
  const csrf = await bff.layer.withContext(event, async (context) => {
    jar(context);
    return bff.layer.csrfToken(event, context);
  });
  return { id: event.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!, csrf };
}

type Who = { id: string; csrf: string };
const get = (who: { id: string }, path = '/x', params: Record<string, string> = {}): TestRequestEvent => requestEvent({ url: `https://app.example/api${path}`, cookies: { '__Host-app-context': who.id }, params });
const send = (who: Who, method: string, body?: unknown, { path = '/x', params = {}, headers = {} }: { path?: string; params?: Record<string, string>; headers?: Record<string, string> } = {}): TestRequestEvent =>
  requestEvent({ url: `https://app.example/api${path}`, method, headers: { origin: 'https://app.example', 'x-app-csrf': who.csrf, 'content-type': 'application/json', ...headers }, cookies: { '__Host-app-context': who.id }, body: body === undefined ? null : JSON.stringify(body), params });

async function answer(response: Response) {
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text.startsWith('{') ? JSON.parse(text) : text };
}

// As WorkflowRouteTests.AnEditorDrawsAndPublishes of Tasselli reads them.
const text = (value: string) => ({ und: value });
const kind = (overrides: Record<string, unknown> = {}) => ({
  key: 'ticket',
  languages: ['en', 'it'],
  variants: [{ key: 'bug', label: text('Bug') }],
  fields: [{ key: 'priority', label: text('priority'), type: 'choice', options: [{ key: 'High', label: text('High') }], operators: ['empty', 'not-empty', 'one-of', 'none-of'], texts: true }],
  permissions: ['helpdesk.tickets.close'],
  roles: [{ key: 'lead', label: text('Lead') }],
  marks: [{ key: 'won', description: 'The deal was won' }],
  triggers: [{ key: 'answered', description: 'The customer answered' }],
  actions: [{ key: 'refund', description: 'Refund the order', permission: 'orders.refund', parameters: [{ key: 'team', label: text('Team'), options: [{ key: 'a', label: text('A') }] }] }],
  webhooks: ['ticket.moved'],
  notifications: true,
  mail: false,
  startEffects: true,
  overrides: true,
  maximumWorkflows: 64,
  ...overrides,
});
const limits = { bytes: 262144, keyLength: 64, languages: 16, states: 64, transitions: 256, who: 20, conditions: 20, levels: 3, options: 256, effects: 10, recipients: 20, titleLength: 160, textLength: 1000 };
const summary = (overrides: Record<string, unknown> = {}) => ({ id, kind: 'ticket', variant: null, version: { number: 2, at: '2026-12-26T10:00:00.1234567+00:00' }, revision: 3, hasDraft: true, ...overrides });
const definition = { languages: ['en'], start: { to: 'new' }, states: [{ key: 'new', label: { en: 'New' }, category: 'to-do', later: { kept: [1, null] } }], transitions: [] };
const detail = (overrides: Record<string, unknown> = {}) => ({
  workflow: summary(),
  current: { definition, problems: [] },
  draft: { definition, problems: [{ code: 'Workflows.Problem.TooMany', path: '$.states', description: 'There are too many entries.', max: 64 }] },
  ...overrides,
});

const logged: unknown[][] = [];
const original = console.error;
afterEach(() => {
  console.error = original;
  logged.length = 0;
});

test('the reads take the scope from the product and answer checked fields without the envelope', async () => {
  const { bff, workflows, fake } = setup({
    [`GET /workflows/kinds${q}&variant=bug`]: [tasselliSuccessResponse({ kinds: [kind({ secret: 'x' })], limits: { ...limits, more: 1 } })],
    [`GET /workflows/workflows${q}`]: [tasselliSuccessResponse({ workflows: [summary({ extra: 1 })] })],
    [`GET ${at}${q}`]: [tasselliSuccessResponse(detail())],
    [`GET ${at}/versions${q}`]: [tasselliSuccessResponse({ versions: [{ number: 2, at: '2026-12-26T10:00:00Z' }] })],
    [`GET ${at}/versions/2${q}`]: [tasselliSuccessResponse({ number: 2, definition })],
  });
  const who = await browser(bff);
  const kinds = await answer(await workflows.kinds(get(who, '/x?variant=bug&scope=other') as never));
  assert.deepEqual(kinds.body, { kinds: [kind()], limits });
  assert.strictEqual(kinds.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual((await answer(await workflows.list(get(who) as never))).body, { workflows: [summary()] });
  const read = await answer(await workflows.get(get(who, '/x', { id }) as never));
  // The definition passes whole, with what this Kit does not know; a problem comes without the words of the backend.
  assert.deepEqual(read.body, { ...detail(), draft: { definition, problems: [{ code: 'Workflows.Problem.TooMany', path: '$.states', max: 64 }] } });
  assert.deepEqual((await answer(await workflows.versions(get(who, '/x', { id }) as never))).body, { versions: [{ number: 2, at: '2026-12-26T10:00:00Z' }] });
  assert.deepEqual((await answer(await workflows.version(get(who, '/x', { id, number: '2' }) as never))).body, { number: 2, definition });
  assert.strictEqual(fake.calls.length, 5);
});

test('the writes send rebuilt bodies: a copy for a variant, the draft with its revision, a discard, a publication', async () => {
  const bodies: unknown[] = [];
  const took = (response: () => Response) => async (request: Request) => {
    bodies.push(request.method === 'DELETE' ? null : await request.json());
    return response();
  };
  const { bff, workflows } = setup({
    [`POST /workflows/workflows${q}`]: [took(() => tasselliSuccessResponse(detail({ workflow: summary({ variant: 'bug', version: null, revision: 1 }), current: null })))],
    [`PUT ${at}/draft${q}`]: [took(() => tasselliSuccessResponse(detail()))],
    [`DELETE ${at}/draft${q}&revision=3`]: [took(() => new Response(null, { status: 204 }))],
    [`POST ${at}/publish${q}`]: [took(() => tasselliSuccessResponse({ number: 3, at: '2026-12-27T10:00:00Z' }))],
  });
  const who = await browser(bff);
  const created = await answer(await workflows.create(send(who, 'POST', { kind: 'ticket', variant: 'bug' }) as never));
  assert.deepEqual([created.status, created.body.workflow.variant, created.body.current], [200, 'bug', null]);
  assert.strictEqual((await workflows.saveDraft(send(who, 'PUT', { revision: 2, definition }, { params: { id } }) as never)).status, 200);
  assert.strictEqual((await workflows.discardDraft(send(who, 'DELETE', undefined, { path: '/x?revision=3', params: { id } }) as never)).status, 204);
  assert.deepEqual((await answer(await workflows.publish(send(who, 'POST', { revision: 3 }, { params: { id } }) as never))).body, { number: 3, at: '2026-12-27T10:00:00Z' });
  assert.deepEqual(bodies, [{ kind: 'ticket', variant: 'bug' }, { revision: 2, definition }, null, { revision: 3 }]);
});

test('a draft of 256 KiB passes and a larger one is 413 before the backend', async () => {
  const { bff, workflows, fake } = setup({ [`PUT ${at}/draft${q}`]: [tasselliSuccessResponse(detail())] });
  const who = await browser(bff);
  const sized = (bytes: number) => ({ revision: 2, definition: { note: 'x'.repeat(bytes - '{"note":""}'.length) } });
  assert.strictEqual((await workflows.saveDraft(send(who, 'PUT', sized(256 * 1024), { params: { id } }) as never)).status, 200);
  const large = await answer(await workflows.saveDraft(send(who, 'PUT', sized(258 * 1024), { params: { id } }) as never));
  assert.deepEqual([large.status, large.body.code], [413, 'Bff.InputTooLarge']);
  assert.strictEqual(fake.calls.length, 1);
});

test('malformed ids, bodies and queries, a refused scope, a missing CSRF token or session reach no backend', async () => {
  const { bff, workflows, fake } = setup();
  const who = await browser(bff);
  const p = { params: { id } };
  const cases: Array<[string, Response, number, string]> = [
    ['a variant with a space', await workflows.kinds(get(who, '/x?variant=a%20b') as never), 400, 'Bff.InvalidInput'],
    ['two variants', await workflows.kinds(get(who, '/x?variant=a&variant=b') as never), 400, 'Bff.InvalidInput'],
    ['an id', await workflows.get(get(who, '/x', { id: 'one' }) as never), 404, 'Bff.RouteRejected'],
    ['a version', await workflows.version(get(who, '/x', { id, number: '0' }) as never), 404, 'Bff.RouteRejected'],
    ['no variant', await workflows.create(send(who, 'POST', { kind: 'ticket' }) as never), 400, 'Bff.InvalidInput'],
    ['an empty variant', await workflows.create(send(who, 'POST', { kind: 'ticket', variant: '' }) as never), 400, 'Bff.InvalidInput'],
    ['a definition that is a list', await workflows.saveDraft(send(who, 'PUT', { revision: 1, definition: [] }, p) as never), 400, 'Bff.InvalidInput'],
    ['no revision', await workflows.saveDraft(send(who, 'PUT', { definition }, p) as never), 400, 'Bff.InvalidInput'],
    ['a revision as text', await workflows.publish(send(who, 'POST', { revision: '1' }, p) as never), 400, 'Bff.InvalidInput'],
    ['a discard without its revision', await workflows.discardDraft(send(who, 'DELETE', undefined, p) as never), 400, 'Bff.InvalidInput'],
    ['another method', await workflows.publish(send(who, 'PUT', { revision: 1 }, p) as never), 404, 'Bff.RouteRejected'],
    ['no CSRF token', await workflows.publish(send({ ...who, csrf: 'x' }, 'POST', { revision: 1 }, p) as never), 403, 'Bff.CsrfRejected'],
    ['no session', await workflows.list(get(await browser(bff, () => {})) as never), 401, 'Bff.SignInRequired'],
  ];
  for (const [name, response, status, code] of cases) {
    const got = await answer(response);
    assert.deepEqual([got.status, got.body.code], [status, code], name);
  }
  for (const scope of [null, '', 'a b', 'tasselli:account']) {
    const { workflows: scoped, bff: other, fake: none } = setup({}, { scope: () => scope });
    assert.strictEqual((await scoped.list(get(await browser(other)) as never)).status, 404);
    assert.strictEqual(none.calls.length, 0);
  }
  assert.strictEqual(fake.calls.length, 0);
});

test('refusals pass with their code; a problem list stays with the backend, and another shape is 502', async () => {
  console.error = (...args: unknown[]) => void logged.push(args);
  const changed = () => tasselliErrorResponse('Workflows.DraftChanged', { status: 409 });
  const { bff, workflows } = setup({
    [`PUT ${at}/draft${q}`]: [changed()],
    [`POST ${at}/publish${q}`]: [tasselliErrorResponse('Workflows.Invalid', { status: 422, error: { errors: [{ code: 'Workflows.Problem.Missing', description: 'secret words', field: '$.start.to', max: null }] } })],
    [`GET ${at}${q}`]: [tasselliSuccessResponse(detail({ draft: { definition: [], problems: [] } })), tasselliSuccessResponse(detail({ workflow: summary({ id: 'x' }) }))],
    [`GET /workflows/kinds${q}`]: [tasselliSuccessResponse({ kinds: [kind({ fields: [{ ...kind().fields[0], type: 'moneyAmount' }], overrides: undefined })], limits }), tasselliSuccessResponse({ kinds: [kind()], limits: {} })],
  });
  const who = await browser(bff);
  const p = { params: { id } };
  const stale = await answer(await workflows.saveDraft(send(who, 'PUT', { revision: 1, definition }, p) as never));
  assert.deepEqual([stale.status, stale.body.code, stale.body.source], [409, 'Workflows.DraftChanged', 'backend']);
  const refused = await answer(await workflows.publish(send(who, 'POST', { revision: 1 }, p) as never));
  assert.deepEqual([refused.status, refused.body.code, refused.body.fields], [422, 'Workflows.Invalid', undefined]);
  for (let turn = 0; turn < 2; turn += 1) assert.strictEqual((await workflows.get(get(who, '/x', { id }) as never)).status, 502);
  const kinds = await answer(await workflows.kinds(get(who) as never));
  assert.strictEqual(kinds.body.kinds[0].fields[0].type, 'unknown');
  // A host from before the conditions could be passed says nothing about it.
  assert.strictEqual(kinds.body.kinds[0].overrides, false);
  assert.strictEqual((await workflows.kinds(get(who) as never)).status, 502);
  assert.deepEqual(logged, []);
});

test('with stepUp a publication sends the held proof once; the draft leaves it held', async () => {
  const seen: Array<[string, string | null]> = [];
  const take = (response: Response) => (request: Request) => (seen.push([request.method, request.headers.get('x-tasselli-step-up')]), response);
  const { bff, workflows } = setup(
    {
      [`PUT ${at}/draft${q}`]: [take(tasselliSuccessResponse(detail()))],
      [`POST ${at}/publish${q}`]: [take(tasselliSuccessResponse({ number: 3, at: '2026-12-27T10:00:00Z' })), take(tasselliErrorResponse('Authentication.StepUpRequired', { status: 401 }))],
    },
    { stepUp: true },
  );
  const who = await browser(bff, (context) => {
    signedIn(context);
    context.bindingId = 'binding-b1';
    context.stepUp = { token: 'proof-1', expiresAt: Date.now() + 60_000, binding: 'binding-b1' };
  });
  const p = { params: { id } };
  await workflows.saveDraft(send(who, 'PUT', { revision: 1, definition }, p) as never);
  assert.strictEqual((await workflows.publish(send(who, 'POST', { revision: 2 }, p) as never)).status, 200);
  const again = await answer(await workflows.publish(send(who, 'POST', { revision: 2 }, p) as never));
  assert.deepEqual([again.status, again.body.code], [409, 'Bff.StepUpRequired']);
  assert.deepEqual(seen, [['PUT', null], ['POST', 'proof-1'], ['POST', null]]);
});

test('with confirm a publication is challenged, verified and sent once more with the ticket', async () => {
  const challengeId = 'c'.repeat(22);
  const ticket = `${challengeId}.${'k'.repeat(43)}`;
  const soon = () => new Date(Date.now() + 300_000).toISOString();
  const tickets: Array<string | null> = [];
  const state = () => tasselliSuccessResponse(tasselliAuthenticationState({ features: { actionConfirmation: true } }));
  const { bff, workflows } = setup(
    {
      'GET /auth/identity/state': [state(), state(), state(), state()],
      'POST /auth/identity/action-confirmations/verify': [tasselliSuccessResponse({ ticket, expiresAt: soon() })],
      [`POST ${at}/publish${q}`]: [
        (request) => (
          tickets.push(request.headers.get('x-tasselli-action-ticket')),
          tasselliErrorResponse('Authentication.ActionConfirmationRequired', { status: 403, type: 5, error: { challengeId, action: 'workflows.publish', reason: 'required', resource: { kind: 'workflow', displayName: 'ticket' }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: soon() } })
        ),
        (request) => (tickets.push(request.headers.get('x-tasselli-action-ticket')), tasselliSuccessResponse({ number: 3, at: '2026-12-27T10:00:00Z' })),
        new Response(null, { status: 404 }),
      ],
    },
    { confirm: true },
  );
  const who = await browser(bff);
  const publish = async (requestId: string) => answer(await workflows.publish(send(who, 'POST', { revision: 2 }, { params: { id }, headers: { 'x-app-request-id': requestId, 'x-app-action-expected': '1' } }) as never));
  const first = await publish('request-000000000001');
  assert.deepEqual([first.status, first.body.code], [403, 'Bff.ActionConfirmationRequired']);
  const verified = await bff.operation(actionConfirmationOperations.verify)(send(who, 'POST', { originalRequestId: 'request-000000000001' }, { headers: { 'x-app-request-id': 'request-000000000002' } }) as never);
  assert.strictEqual(verified.status, 200);
  assert.deepEqual((await publish('request-000000000001')).body, { number: 3, at: '2026-12-27T10:00:00Z' });
  assert.deepEqual(tickets, [null, ticket]);
  const unknown = await publish('request-000000000003');
  assert.deepEqual([unknown.status, unknown.body.code], [404, 'Workflows.NotFound']);
});

test('createWorkflows checks its options and that the BFF accepts its upstream routes', () => {
  const store = memoryContextStore();
  const scope = () => 'a';
  assert.throws(() => createWorkflows(createBff({ config, store }), { scope }), TypeError, /workflowRoutes\("\/workflows"\)/);
  const bff = createBff({ config, store, routes: workflowRoutes('/flows') });
  assert.throws(() => createWorkflows(bff, { scope }), TypeError, /workflowRoutes/);
  assert.doesNotThrow(() => createWorkflows(bff, { scope, upstream: '/flows', stepUp: true }));
  assert.throws(() => createWorkflows(bff, { upstream: '/flows' } as never), TypeError, /scope/);
  assert.throws(() => createWorkflows({} as never, { scope }), TypeError);
  assert.throws(() => createWorkflows(bff, { scope, upstream: '/flows', stepUp: true, confirm: true }), TypeError, /exclude/);
  assert.throws(() => createWorkflows(bff, { scope, upstream: '/flows', confirm: true }), TypeError, /actionConfirmation/);
  const headless = createBff({ config, store, routes: workflowRoutes(), stepUp: { strategy: elevation({ header: null }) } });
  assert.throws(() => createWorkflows(headless, { scope, stepUp: true }), TypeError, /header/);
  const plain = createBff({ config, store, routes: workflowRoutes().map(({ confirmable: _, ...route }) => route), ceremonies: ceremonyTable({ enable: [], entries: { ...actionConfirmation() } }) });
  assert.throws(() => createWorkflows(plain, { scope, confirm: true }), TypeError, /confirmable/);
  assert.throws(() => workflowRoutes('/a/'), TypeError);
});
