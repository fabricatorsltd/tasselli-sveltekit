// Tasselli 0.34's action confirmation through the Kit's BFF, against the contract host's confirmable project routes
// (contract/tasselli-host/ActionConfirmation.cs): the challenge, the verification, the write sent again with its ticket,
// the guard, a changed state, an expired ticket and a ticket the host finds used. Runs from Tasselli 0.34 only.
import { randomBytes } from 'node:crypto';
import { afterEach, assert, describe, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable, field, type CeremonyEntry } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import type { KitContext } from '@tasselli/sveltekit-bff/context';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';

// The host registers the three features from 0.34; scripts/contract.mjs sets CONTRACT_ACCESS=1 for such a run.
const serves = process.env.CONTRACT_ACCESS === '1';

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
const stateKey = randomBytes(32).toString('base64url');
const ticketShape = /[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/;

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

const projectId = field.text(36, { pattern: /^[0-9a-f-]{36}$/ });
const entries: Record<string, CeremonyEntry> = {
  ...actionConfirmation(),
  '/projects/delete': { kind: 'write', access: 'session', method: 'DELETE', path: '/contract/projects/{id}', fields: { id: projectId }, confirm: true },
  '/projects/rename': { kind: 'write', access: 'session', method: 'POST', path: '/contract/projects/{id}/rename', fields: { id: projectId, name: field.text(50) }, confirm: true, answer: ['name'] },
  '/projects/archive': { kind: 'write', access: 'session', method: 'POST', path: '/contract/projects/{id}/archive', fields: { id: projectId }, confirm: true },
  // A product write every host has (the notes stand-in), confirmable in the table: what a host before 0.34 does with it.
  '/notes/confirm': { kind: 'write', access: 'session', method: 'POST', path: '/contract/notes/plain', fields: { text: field.text(20) }, confirm: true, answer: ['id'] },
};

let counter = 0;
const requestId = () => `confirm-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

async function advanceHostClock(seconds: number) {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds: seconds }) });
  assert.equal(response.status, 200);
}

async function seed(name: string): Promise<string> {
  const response = await fetch(`${backend}/contract/test/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
  assert.equal(response.status, 200);
  return ((await response.json()) as { id: string }).id;
}
const touch = async (id: string) => assert.equal((await fetch(`${backend}/contract/test/projects/${id}/touch`, { method: 'POST' })).status, 204);
const projects = async () => (await (await fetch(`${backend}/contract/test/projects`)).json()) as { id: string; name: string; version: number; effects: number }[];
const found = async (id: string) => (await projects()).find((project) => project.id === id);

// One browser with the BFF and the table of a product that confirms its project writes.
function browser() {
  const exchanges: string[] = [];
  exchanged = exchanges;
  // The headers of every upstream write the BFF sent, for what travels and what does not.
  const sent: { method: string; path: string; status: number; expected: string | null; ticket: string | null; key: string | null }[] = [];
  let loseNext = false;
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        const url = new URL(input instanceof Request ? input.url : input);
        const headers = new Headers(init?.headers);
        if (url.pathname.startsWith('/contract/projects/')) {
          sent.push({ method: init?.method ?? 'GET', path: url.pathname, status: response.status, expected: headers.get('x-tasselli-action-expected'), ticket: headers.get('x-tasselli-action-ticket'), key: headers.get('idempotency-key') });
        }
        const code = response.status >= 400 ? (/"code":"([^"]+)"/.exec(await response.clone().text())?.[1] ?? '') : '';
        exchanges.push(`${init?.method ?? 'GET'} ${url.pathname} ${response.status} ${code}`.trim());
        if (loseNext && url.pathname.startsWith('/contract/projects/')) {
          loseNext = false;
          await response.body?.cancel();
          throw new TypeError('The connection closed before the answer.');
        }
        return response;
      },
    }),
    ceremonies: ceremonyTable({ enable: ['/login/password', '/reauthentication/password'], entries }),
  });
  let id: string | undefined;
  let csrf: string | undefined;

  const event = (init: { url?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    requestEvent({ url: init.url ?? `${publicOrigin}/api/state`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { [contextCookie]: id } : {} });

  async function send(handler: (event: any) => Response | Promise<Response>, init: Parameters<typeof event>[0] = {}) {
    const request = event(init);
    const response = await handler(request);
    const write = request.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
    if (write?.value) id = write.value;
    return response;
  }
  async function state() {
    const body = await (await send(bff.getState)).json();
    csrf = body.csrf;
    return body;
  }
  async function op(path: string, body: unknown = {}, options: { requestId?: string; asks?: boolean } = {}) {
    if (!csrf) await state();
    const response = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': options.requestId ?? requestId(), ...(options.asks === false ? {} : { 'x-app-action-expected': '1' }) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : undefined;
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json, text };
  }
  async function within<T>(action: (context: KitContext<null>) => T | Promise<T>): Promise<T> {
    if (!id) await state();
    return bff.layer.withContext(event({ method: 'POST', url: `${publicOrigin}/api/x` }), async (context) => action(context));
  }
  async function signIn() {
    const answer = await op('/login/password', { login, password }, { asks: false });
    assert.equal(answer.status, 200, answer.text);
    return answer;
  }
  return { bff, op, state, within, signIn, sent, lose: () => (loseNext = true), exchanges };
}

describe.skipIf(!serves)('action confirmation against a Tasselli 0.34 host', () => {
  test('the state says the host can challenge', async () => {
    const b = browser();
    await b.signIn();
    const state = await b.state();
    assert.deepEqual(state.identity.features, { actionConfirmation: true });
  });

  test('a delete is challenged, verified with its phrase and sent again once with the ticket and the key of the first send', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Billing API');
    const first = requestId();
    const challenged = await b.op('/projects/delete', { id }, { requestId: first });
    assert.deepEqual([challenged.status, challenged.body.code], [403, 'Bff.ActionConfirmationRequired'], challenged.text);
    const challenge = challenged.body.challenge;
    assert.equal(challenge.originalRequestId, first);
    assert.equal(challenge.action, 'project.delete');
    assert.equal(challenge.reason, 'required');
    assert.deepEqual(challenge.resource, { kind: 'project', displayName: 'Billing API' });
    assert.deepEqual(challenge.phrase, { text: 'Billing API', caseSensitive: false });
    assert.equal(challenge.count, 1);
    assert.equal(challenge.assurance.level, 'primary');
    assert.deepEqual(challenge.methods, ['primary']);
    assert.notProperty(challenge, 'challengeId');
    assert.isDefined(await found(id), 'nothing is deleted by the challenge');

    const wrong = await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'Another API' });
    assert.deepEqual([wrong.status, wrong.body.code, wrong.body.params], [400, 'Authentication.ActionPhraseMismatch', { attemptsLeft: 4 }], wrong.text);
    const verified = await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'billing api' });
    assert.equal(verified.status, 200, verified.text);
    assert.notProperty(verified.body, 'value');
    assert.notMatch(verified.text, ticketShape, 'the ticket is not in the answer');
    assert.isDefined(await found(id));

    const done = await b.op('/projects/delete', { id }, { requestId: first });
    assert.equal(done.status, 200, done.text);
    assert.isUndefined(await found(id), 'deleted once the person confirmed');
    const writes = b.sent.filter((call) => call.method === 'DELETE');
    assert.equal(writes.length, 2);
    assert.deepEqual([writes[0]!.expected, writes[0]!.ticket, writes[0]!.status], ['1', null, 403]);
    assert.match(writes[0]!.key!, /^[A-Za-z0-9_-]{16,128}$/);
    assert.deepEqual([writes[1]!.expected, writes[1]!.status], [null, 204]);
    assert.match(writes[1]!.ticket!, ticketShape);
    assert.equal(writes[1]!.key, writes[0]!.key, 'the key the challenge was bound to');
    const held = await b.within((context) => context.actionChallenges);
    assert.isUndefined(held, 'nothing is held after the write');
    assert.notMatch(await b.within((context) => JSON.stringify(context.receipts)), ticketShape, 'nor a receipt');
  });

  test('a rename that needs only an acknowledgement is sent again with its body, and the same request id runs it once', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Old name');
    const first = requestId();
    const challenged = await b.op('/projects/rename', { id, name: 'New name' }, { requestId: first });
    assert.equal(challenged.body.code, 'Bff.ActionConfirmationRequired', challenged.text);
    assert.deepEqual([challenged.body.challenge.phrase, challenged.body.challenge.assurance, challenged.body.challenge.methods], [null, null, []]);
    assert.equal((await b.op(actionConfirmationOperations.verify, { originalRequestId: first })).status, 200);
    const done = await b.op('/projects/rename', { id, name: 'New name' }, { requestId: first });
    assert.deepEqual([done.status, done.body.value], [200, { name: 'New name' }], done.text);
    const again = await b.op('/projects/rename', { id, name: 'New name' }, { requestId: first });
    assert.equal(again.status, 200);
    const project = await found(id);
    assert.deepEqual([project?.name, project?.effects], ['New name', 1], 'one effect, and the repeat was the receipt');
  });

  test('a phrase that is not asked for, or one that is missing, never reaches the host', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Phrase');
    const first = requestId();
    await b.op('/projects/rename', { id, name: 'x' }, { requestId: first });
    const extra = await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'x' });
    assert.deepEqual([extra.status, extra.body.code], [400, 'Bff.InvalidInput']);
    const delete1 = requestId();
    await b.op('/projects/delete', { id }, { requestId: delete1 });
    const missing = await b.op(actionConfirmationOperations.verify, { originalRequestId: delete1 });
    assert.deepEqual([missing.status, missing.body.code], [400, 'Bff.InvalidInput']);
    assert.notInclude(b.exchanges.join('\n'), 'verify 400');
  });

  test('a state that changed under the ticket is a fresh challenge, and a third one in a row is a loop', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Moving');
    const first = requestId();
    await b.op('/projects/delete', { id }, { requestId: first });
    const verify = () => b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'moving' });
    const repeat = () => b.op('/projects/delete', { id }, { requestId: first });
    await verify();
    await touch(id);
    const second = await repeat();
    assert.deepEqual([second.status, second.body.code, second.body.challenge.reason], [403, 'Bff.ActionConfirmationRequired', 'changed'], second.text);
    await verify();
    await touch(id);
    const third = await repeat();
    assert.equal(third.body.challenge.reason, 'changed');
    await verify();
    await touch(id);
    const loop = await repeat();
    assert.deepEqual([loop.status, loop.body.code], [409, 'Bff.ConfirmationLoop'], loop.text);
    assert.isDefined(await found(id), 'nothing was deleted');
    assert.isUndefined(await b.within((context) => context.actionChallenges));
  });

  test('a state that changed once is confirmed again and goes through', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Once more');
    const first = requestId();
    await b.op('/projects/delete', { id }, { requestId: first });
    await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'once more' });
    await touch(id);
    assert.equal((await b.op('/projects/delete', { id }, { requestId: first })).body.challenge.reason, 'changed');
    await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'once more' });
    assert.equal((await b.op('/projects/delete', { id }, { requestId: first })).status, 200);
    assert.isUndefined(await found(id));
  });

  test('an expired ticket is a fresh challenge, an authentication gone stale is proven again, and the write then goes through', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Slow');
    const first = requestId();
    await b.op('/projects/delete', { id }, { requestId: first });
    assert.equal((await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'slow' })).status, 200);
    // The host's clock moves past the ticket (30 seconds) and the recent authentication (30 seconds), and not past the
    // minute an access credential lasts; the Kit's clock does not move.
    await advanceHostClock(35);
    const expired = await b.op('/projects/delete', { id }, { requestId: first });
    assert.deepEqual([expired.status, expired.body.code, expired.body.challenge.reason], [403, 'Bff.ActionConfirmationRequired', 'expired'], expired.text);
    assert.isDefined(await found(id));
    const stale = await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'slow' });
    assert.deepEqual([stale.status, stale.body.code], [409, 'Bff.StepUpRequired'], stale.text);
    assert.equal((await b.op('/reauthentication/password', { password }, { asks: false })).status, 200);
    assert.equal((await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'slow' })).status, 200);
    const done = await b.op('/projects/delete', { id }, { requestId: first });
    assert.equal(done.status, 200, done.text);
    assert.isUndefined(await found(id));
  });

  test('a write whose answer was lost stays unknown, and the ticket sent again is answered as already completed', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Committed');
    const first = requestId();
    await b.op('/projects/delete', { id }, { requestId: first });
    await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'committed' });
    // What the BFF holds for this write, taken before the send that spends the ticket.
    const kept = await b.within((context) => structuredClone(context.actionChallenges![0]!));
    b.lose();
    const lost = await b.op('/projects/delete', { id }, { requestId: first });
    assert.equal(lost.status, 503, lost.text);
    assert.isUndefined(await found(id), 'the host ran it');
    const unknown = await b.op('/projects/delete', { id }, { requestId: first });
    assert.deepEqual([unknown.status, unknown.body.code], [409, 'Bff.OutcomeUnknown']);
    assert.equal(b.sent.filter((call) => call.method === 'DELETE').length, 2, 'the BFF never sent it again by itself');
    // Only a person who confirmed it again, here put back by hand, sends the same ticket and key: the host says it is done.
    await b.within((context) => void (context.actionChallenges = [kept]));
    const completed = await b.op('/projects/delete/resume', { originalRequestId: first }, { requestId: requestId() });
    assert.deepEqual([completed.status, completed.body.code], [409, 'Bff.ActionAlreadyCompleted'], completed.text);
    assert.isUndefined(await b.within((context) => context.actionChallenges));
  });

  test('a provider return resumes from the held body: a fresh challenge with no ticket, then the write with it', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Resumed');
    const first = requestId();
    await b.op('/projects/delete', { id }, { requestId: first });
    const again = await b.op('/projects/delete/resume', { originalRequestId: first }, { requestId: requestId() });
    assert.deepEqual([again.status, again.body.code, again.body.challenge.originalRequestId], [403, 'Bff.ActionConfirmationRequired', first], again.text);
    assert.equal((await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'resumed' })).status, 200);
    const done = await b.op('/projects/delete/resume', { originalRequestId: first }, { requestId: requestId() });
    assert.equal(done.status, 200, done.text);
    assert.isUndefined(await found(id));
    const writes = b.sent.filter((call) => call.method === 'DELETE');
    assert.deepEqual(new Set(writes.map((call) => call.key)).size, 1, 'one key through the challenge, the resume and the ticket');
  });

  test('the guard refuses a first call to a write that declares no action, and a classic write goes through', async () => {
    const b = browser();
    await b.signIn();
    const id = await seed('Plain');
    const guarded = await b.op('/projects/archive', { id }, { requestId: requestId() });
    assert.deepEqual([guarded.status, guarded.body.code], [400, 'Authentication.ActionConfirmationNotConfigured'], guarded.text);
    assert.equal((await found(id))?.effects, 0, 'the handler never ran');
    assert.isUndefined(await b.within((context) => context.actionChallenges));
    const classic = await b.op('/projects/archive', { id }, { requestId: requestId(), asks: false });
    assert.equal(classic.status, 200, classic.text);
    assert.equal((await found(id))?.effects, 1);
    const writes = b.sent.filter((call) => call.path.endsWith('/archive'));
    assert.deepEqual(writes.map((call) => call.expected), ['1', null]);
  });

  test('a write for a project the person cannot see is no challenge', async () => {
    const b = browser();
    await b.signIn();
    const missing = await b.op('/projects/delete', { id: '00000000-0000-4000-8000-000000000000' }, { requestId: requestId() });
    assert.equal(missing.status, 404, missing.text);
    assert.isUndefined(await b.within((context) => context.actionChallenges));
  });
});

describe.skipIf(serves)('a confirmable write against a host before Tasselli 0.34', () => {
  const executions = async () => ((await (await fetch(`${backend}/contract/test/notes`)).json()) as { executions: number }).executions;

  test('a first call that asks for the guard is refused before anything is sent, and a classic write goes through', async () => {
    const b = browser();
    await b.signIn();
    const state = await b.state();
    assert.notProperty(state.identity, 'features', 'an older host advertises no capability');
    const before = await executions();
    const refused = await b.op('/notes/confirm', { text: 'hello' }, { requestId: requestId() });
    assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.ActionConfirmationUnavailable'], refused.text);
    assert.equal(await executions(), before, 'nothing reached the host');
    assert.equal(b.exchanges.filter((line) => line.includes('/contract/notes/plain')).length, 0);
    const classic = await b.op('/notes/confirm', { text: 'hello' }, { requestId: requestId(), asks: false });
    assert.equal(classic.status, 200, classic.text);
    assert.equal(await executions(), before + 1);
  });
});
