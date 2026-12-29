// The workflows an administrator draws, through the Kit's BFF (createWorkflows), against a Tasselli 0.40 host that maps
// MapTasselliWorkflows over its SQLite database (contract/tasselli-host/Workflows.cs). Runs only when scripts/contract.mjs
// built the host with the workflow packages (CONTRACT_WORKFLOWS). The host maps the routes again under /workflows-stepped
// with a step-up on Publish, which the BFF serves with `stepUp: true`. The cases share the workflows and run in order.
import { randomBytes } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { createWorkflows, workflowRoutes } from '@tasselli/sveltekit-bff/workflows';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';

const serves = process.env.CONTRACT_WORKFLOWS === '1';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = serves ? setting('CONTRACT_BACKEND') : '';
const publicOrigin = serves ? setting('CONTRACT_PUBLIC_ORIGIN') : '';
const bffSecret = serves ? setting('CONTRACT_BFF_SECRET') : '';
const login = serves ? setting('CONTRACT_LOGIN') : '';
const password = serves ? setting('CONTRACT_PASSWORD') : '';
const scope = 'contract:desk';
const otherScope = 'contract/desk-other';
const contextCookie = '__Host-app-context';
const stateKey = randomBytes(32).toString('base64url');
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

const exchanges: string[] = [];
afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanges.join('\n')}`);
});

const bff = createBff<null>({
  config,
  store: memoryContextStore(),
  send: () => ({
    origin: backend,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      const target = new URL(input instanceof Request ? input.url : input);
      const code = response.status >= 400 ? (/"code":"([^"]+)"/.exec(await response.clone().text())?.[1] ?? '') : '';
      const proof = new Headers(init?.headers).has('x-tasselli-step-up') ? ' (proof)' : '';
      exchanges.push(`${init?.method ?? 'GET'} ${target.pathname}${target.search} ${response.status} ${code}`.trim() + proof);
      return response;
    },
  }),
  routes: [...workflowRoutes(), ...workflowRoutes('/workflows-stepped')],
  ceremonies: ceremonyTable({ enable: ['/login/password', '/reauthentication/password'] }),
});
const admitted = new Set([scope, otherScope, 'contract:closed']);
const productScope = (event: { url: URL }) => {
  const asked = event.url.searchParams.get('scope');
  return asked === null ? scope : admitted.has(asked) ? asked : null;
};
const workflows = createWorkflows(bff, { scope: productScope });
const stepped = createWorkflows(bff, { upstream: '/workflows-stepped', scope: productScope, stepUp: true });
type Handler = keyof typeof workflows;

let id: string | undefined;
let csrf: string | undefined;
let counter = 0;

async function send(handler: (event: any) => Response | Promise<Response>, method: string, path: string, body?: unknown, params: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const event = requestEvent({
    url: `${publicOrigin}/api${path}`,
    method,
    headers: { ...(method === 'GET' ? {} : { origin: publicOrigin, ...(csrf ? { 'x-app-csrf': csrf } : {}) }), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    cookies: id ? { [contextCookie]: id } : {},
    params,
  });
  const response = await handler(event);
  const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
  if (write?.value) id = write.value;
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
}

const call = (handler: Handler, method = 'GET', query = '', body?: unknown, params: Record<string, string> = {}, on = workflows) => send(on[handler], method, `/workflows${query}`, body, params);
const ceremony = (path: '/login/password' | '/reauthentication/password', body: unknown) => send(bff.operation(path), 'POST', path, body, {}, { 'x-app-request-id': `flows-${Date.now()}-${String(++counter).padStart(6, '0')}` });

async function seed(inScope: string) {
  const response = await fetch(`${backend}/contract/test/workflows/seed?scope=${encodeURIComponent(inScope)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(drawing()) });
  assert.equal(response.status, 200, await response.clone().text());
  return ((await response.json()) as { published: boolean }).published;
}

const drawing = () => ({
  languages: ['en', 'it'],
  start: { to: 'new' },
  states: [
    { key: 'new', label: { en: 'New', it: 'Nuovo' }, category: 'to-do' },
    { key: 'closed', label: { en: 'Closed', it: 'Chiuso' }, category: 'done', marks: ['won'] },
  ],
  transitions: [
    { key: 'close', from: ['new'], to: 'closed', label: { en: 'Close', it: 'Chiudi' }, who: [{ everyone: true }], when: { all: [{ field: 'resolution', is: 'not-empty' }] }, message: { en: 'Write a resolution first.' } },
    { key: 'reopen', from: ['closed'], to: 'new', label: { en: 'Reopen' }, trigger: 'answered' },
  ],
});

let bug: { id: string; revision: number };

test.runIf(serves)('the kinds list what the host declared, with every limit the editor reads', async () => {
  assert.equal(await seed(scope), true);
  assert.equal(await seed(scope), false, 'a second seed changes nothing');
  assert.equal((await call('kinds')).body.code, 'Bff.SignInRequired');
  csrf = (await send(bff.getState, 'GET', '/state')).body.csrf;
  const signedIn = await ceremony('/login/password', { login, password });
  assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
  csrf = signedIn.body.state.csrf;

  const answer = await call('kinds');
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(answer.headers.get('cache-control'), 'private, no-store');
  const [kind] = answer.body.kinds;
  assert.equal(answer.body.kinds.length, 1);
  assert.deepEqual([kind.key, kind.variants.map((item: { key: string }) => item.key), kind.fields.map((item: { key: string; type: string }) => [item.key, item.type])], ['ticket', ['bug'], [['resolution', 'text']]]);
  assert.include(kind.fields[0].operators, 'not-empty');
  assert.deepEqual([kind.marks, kind.triggers], [[{ key: 'won', description: 'The deal was won' }], [{ key: 'answered', description: 'The customer answered' }]]);
  assert.deepEqual([kind.notifications, kind.mail, kind.overrides], [false, false, false]);
  for (const [name, value] of Object.entries(answer.body.limits)) assert.isAbove(value as number, 0, name);
  assert.equal((await call('kinds', 'GET', '?variant=bug')).status, 200);
});

test.runIf(serves)('a workflow for a variant starts as a copy, and creating it again gives the same one', async () => {
  const listed = await call('list');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.workflows.map((item: any) => [item.kind, item.variant, item.version?.number, item.hasDraft]), [['ticket', null, 1, false]]);

  const created = await call('create', 'POST', '', { kind: 'ticket', variant: 'bug' });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.match(created.body.workflow.id, guid);
  assert.deepEqual([created.body.workflow.variant, created.body.workflow.version, created.body.workflow.hasDraft, created.body.current], ['bug', null, true, null]);
  assert.deepEqual(created.body.draft, { definition: drawing(), problems: [] });
  bug = { id: created.body.workflow.id, revision: created.body.workflow.revision };
  assert.equal((await call('create', 'POST', '', { kind: 'ticket', variant: 'bug' })).body.workflow.id, bug.id);
});

test.runIf(serves)('a draft keeps what the Kit does not know, a problem comes with its place and stops the publication, and an old revision is refused', async () => {
  const paths = (body: { draft: { problems: Array<{ path: string }> } }) => body.draft.problems.map((item) => item.path);
  const old = bug.revision;
  const unknown = { ...drawing(), later: { kept: [1, 'two'] } };
  const strange = await call('saveDraft', 'PUT', '', { revision: old, definition: unknown }, { id: bug.id });
  assert.equal(strange.status, 200, JSON.stringify(strange.body));
  assert.deepEqual(strange.body.draft.definition, unknown);
  assert.deepEqual(paths(strange.body), ['$.later']);
  assert.isAbove(strange.body.workflow.revision, old);

  const wrong = drawing();
  wrong.transitions[0]!.to = 'nowhere';
  const saved = await call('saveDraft', 'PUT', '', { revision: strange.body.workflow.revision, definition: wrong }, { id: bug.id });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.include(paths(saved.body), '$.transitions[0].to');
  bug.revision = saved.body.workflow.revision;

  const refused = await call('publish', 'POST', '', { revision: bug.revision }, { id: bug.id });
  assert.deepEqual([refused.status, refused.body.code], [422, 'Workflows.Invalid'], JSON.stringify(refused.body));
  const stale = await call('saveDraft', 'PUT', '', { revision: old, definition: drawing() }, { id: bug.id });
  assert.deepEqual([stale.status, stale.body.code], [409, 'Workflows.DraftChanged'], JSON.stringify(stale.body));

  const mended = await call('saveDraft', 'PUT', '', { revision: bug.revision, definition: drawing() }, { id: bug.id });
  assert.deepEqual([mended.status, mended.body.draft.problems], [200, []], JSON.stringify(mended.body));
  bug.revision = mended.body.workflow.revision;
});

test.runIf(serves)('a publication gives the next version, and a host that steps it up takes one proof for it', async () => {
  const first = await call('publish', 'POST', '', { revision: bug.revision }, { id: bug.id });
  assert.deepEqual([first.status, first.body.number], [200, 1], JSON.stringify(first.body));
  let read = await call('get', 'GET', '', undefined, { id: bug.id });
  assert.deepEqual([read.body.workflow.version, read.body.workflow.hasDraft, read.body.draft], [first.body, false, null]);
  assert.deepEqual(read.body.current, { definition: drawing(), problems: [] });

  const next = drawing();
  next.states[0]!.label.en = 'Open';
  const saved = await call('saveDraft', 'PUT', '', { revision: read.body.workflow.revision, definition: next }, { id: bug.id }, stepped);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const { revision } = saved.body.workflow;
  // The sign-in itself counts for two minutes: the host's clock moves past them.
  const clock = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds: 180 }) });
  assert.equal(clock.status, 200);
  assert.equal((await call('list')).status, 200, 'the access token lapsed with the clock and is renewed here');
  let mark = exchanges.length;
  const refused = await call('publish', 'POST', '', { revision }, { id: bug.id }, stepped);
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], JSON.stringify(refused.body));
  assert.deepEqual(exchanges.slice(mark).filter((item) => item.includes('/publish')), [`POST /workflows-stepped/workflows/${bug.id}/publish?scope=contract%3Adesk 401 Authentication.ReauthenticationRequired`]);
  assert.equal((await ceremony('/reauthentication/password', { password })).status, 200);
  mark = exchanges.length;
  const second = await call('publish', 'POST', '', { revision }, { id: bug.id }, stepped);
  assert.deepEqual([second.status, second.body.number], [200, 2], JSON.stringify(second.body));
  assert.deepEqual(exchanges.slice(mark), [`POST /workflows-stepped/workflows/${bug.id}/publish?scope=contract%3Adesk 200 (proof)`]);

  const versions = await call('versions', 'GET', '', undefined, { id: bug.id });
  assert.deepEqual(versions.body.versions, [second.body, first.body]);
  read = await call('version', 'GET', '', undefined, { id: bug.id, number: '1' });
  assert.deepEqual(read.body, { number: 1, definition: drawing() });
});

test.runIf(serves)('a draft that is thrown away leaves the version in force, and a scope or a workflow of somebody else answers not found', async () => {
  const before = (await call('get', 'GET', '', undefined, { id: bug.id })).body.workflow.revision;
  const saved = await call('saveDraft', 'PUT', '', { revision: before, definition: drawing() }, { id: bug.id });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const dropped = await call('discardDraft', 'DELETE', `?revision=${saved.body.workflow.revision}`, undefined, { id: bug.id });
  assert.equal(dropped.status, 204, JSON.stringify(dropped.body));
  const read = await call('get', 'GET', '', undefined, { id: bug.id });
  assert.deepEqual([read.body.draft, read.body.workflow.version.number], [null, 2]);

  const closed = await call('list', 'GET', '?scope=contract:closed');
  assert.deepEqual([closed.status, closed.body.code], [404, 'Workflows.NotFound'], JSON.stringify(closed.body));
  const elsewhere = await call('get', 'GET', `?scope=${encodeURIComponent(otherScope)}`, undefined, { id: bug.id });
  assert.deepEqual([elsewhere.status, elsewhere.body.code], [404, 'Workflows.NotFound'], JSON.stringify(elsewhere.body));
  assert.deepEqual((await call('list', 'GET', `?scope=${encodeURIComponent(otherScope)}`)).body.workflows, []);
});
