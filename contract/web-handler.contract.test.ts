// The BFF through the web handler of @tasselli/bff/web, as an application without SvelteKit serves it, against the same
// host: login, second factor, refresh in two tabs, step-up, an action confirmation, a retried write and logout. Every
// request is a standard Request, with the cookies as the browser holds them.
import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/bff';
import { actionConfirmation, actionConfirmationOperations, ceremonyTable, field } from '@tasselli/bff/ceremonies';
import { defineBffConfig } from '@tasselli/bff/config';
import { memoryContextStore } from '@tasselli/bff/testing';
import { bffRoutes, createWebHandler } from '@tasselli/bff/web';

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set; run the contract test with npm run test:contract.`);
  return value;
}

const backend = setting('CONTRACT_BACKEND');
const publicOrigin = setting('CONTRACT_PUBLIC_ORIGIN');
const bffSecret = setting('CONTRACT_BFF_SECRET');
const password = setting('CONTRACT_PASSWORD');
const login = 'web@contract.test';
const stateKey = randomBytes(32).toString('base64url');

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let exchanges: string[] = [];
afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanges.join('\n')}`);
});

const bff = createBff<null>({
  config,
  store: memoryContextStore(),
  routes: [{ method: 'POST', path: /^\/contract\/orders\/approve$/ }],
  send: () => ({
    origin: backend,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      exchanges.push(`${init?.method ?? 'GET'} ${new URL(input instanceof Request ? input.url : input).pathname} ${response.status}`);
      return response;
    },
  }),
  ceremonies: ceremonyTable({
    entries: {
      ...actionConfirmation(),
      '/projects/delete': { kind: 'write', access: 'session', method: 'DELETE', path: '/contract/projects/{id}', fields: { id: field.text(36, { pattern: /^[0-9a-f-]{36}$/ }) }, confirm: true },
      '/notes/add': { kind: 'write', access: 'session', method: 'POST', path: '/contract/notes', fields: { text: field.text(20) }, answer: ['id'], retry: 'idempotent' },
    },
  }),
});
const handle = createWebHandler({
  config,
  // A Request made here has no Host header.
  hostCheck: 'url',
  clientAddress: () => '203.0.113.7',
  routes: [
    ...bffRoutes(bff),
    {
      method: 'POST',
      path: '/api/orders/approve',
      handler: (event) =>
        bff.layer.withContext(event, async (context) => {
          await bff.session.admitWrite(event, context);
          return Response.json((await bff.elevation.stepUpWrite(event, context, '/contract/orders/approve', {}, { method: 'POST' })).data);
        }),
    },
  ],
});

let counter = 0;
const requestId = () => `web-${Date.now()}-${String(++counter).padStart(8, '0')}`;

function browser() {
  const cookies = new Map<string, string>();
  let csrf: string | undefined;
  async function send(path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const response = (await handle(new Request(`${publicOrigin}${path}`, { ...init, headers: { ...init.headers, ...(cookies.size ? { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; ') } : {}) } })))!;
    for (const line of response.headers.getSetCookie()) {
      assert.match(line, /^__Host-[^;]+;.*Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (value) cookies.set(name!, value);
      else cookies.delete(name!);
    }
    const text = await response.text();
    const body = text ? JSON.parse(text) : undefined;
    csrf = body?.state?.csrf ?? body?.csrf ?? csrf;
    return { status: response.status, body, text };
  }
  const state = async () => (await send('/api/state')).body;
  async function op(path: string, body: unknown = {}, id = requestId()) {
    if (!csrf) await state();
    return send(`/api${path}`, { method: 'POST', headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': id, 'x-app-action-expected': '1' }, body: JSON.stringify(body) });
  }
  return { op, state };
}

// RFC 6238 with Tasselli's parameters (SHA-1, 6 digits, 30 seconds).
function totp(secret: string, at: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const step = Buffer.alloc(8);
  step.writeBigInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)))).update(step).digest();
  return String((digest.readUInt32BE(digest[digest.length - 1]! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function hostNow(advanceSeconds = 0): Promise<number> {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds }) });
  assert.equal(response.status, 200);
  return Date.parse(((await response.json()) as { now: string }).now);
}
const count = (line: string) => exchanges.filter((exchange) => exchange === line).length;

test('a person signs in, refreshes in two tabs, steps up, repeats a write and signs out through the web handler', async () => {
  exchanges = [];
  const b = browser();
  assert.equal((await b.state()).status, 'anonymous');
  assert.equal((await b.op('/login/password', { login, password })).body.state.status, 'authenticated');

  // The access token lapsed at the host: two tabs read the state together, and the session is renewed once.
  await hostNow(90);
  const tabs = await Promise.all([b.state(), b.state()]);
  assert.deepEqual(tabs.map(({ status }) => status), ['authenticated', 'authenticated']);
  assert.equal(count('POST /auth/session/browser/refresh 200'), 1);

  // A write whose answer the browser lost is sent again with its request id, and runs once.
  const id = requestId();
  const [note, again] = [await b.op('/notes/add', { text: 'once' }, id), await b.op('/notes/add', { text: 'once' }, id)];
  assert.equal(note.status, 200, note.text);
  assert.deepEqual(again.body.value, note.body.value);
  assert.equal(count('POST /contract/notes 200'), 1);

  // The step-up: refused without a proof, done once with it.
  await hostNow(150);
  const refused = await b.op('/orders/approve');
  assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], refused.text);
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const approved = await b.op('/orders/approve');
  assert.deepEqual([approved.status, approved.body.value], [200, { approved: true }], approved.text);

  // A second factor, asked for at the next sign-in.
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, begun.text);
  const secret = begun.body.value.sharedSecret as string;
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(secret, await hostNow()) });
  assert.equal(enrolled.status, 200, enrolled.text);
  assert.equal((await b.op('/session/sign-out')).body.state.status, 'anonymous');
  assert.equal((await b.state()).status, 'anonymous');
  assert.equal((await b.op('/login/password', { login, password })).body.state.status, 'second-factor-required');
  const second = await b.op('/login/second-factor/totp', { code: totp(secret, await hostNow(31)) });
  assert.equal(second.body.state?.status, 'authenticated', second.text);
});

test.skipIf(process.env.CONTRACT_ACCESS !== '1')('a person confirms a delete with its phrase through the web handler', async () => {
  exchanges = [];
  const b = browser();
  assert.equal((await b.op('/login/password', { login: setting('CONTRACT_LOGIN'), password })).status, 200);
  const seeded = await fetch(`${backend}/contract/test/projects`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Web API' }) });
  const { id } = (await seeded.json()) as { id: string };
  const first = requestId();
  const challenged = await b.op('/projects/delete', { id }, first);
  assert.deepEqual([challenged.status, challenged.body.code], [403, 'Bff.ActionConfirmationRequired'], challenged.text);
  assert.equal((await b.op(actionConfirmationOperations.verify, { originalRequestId: first, phrase: 'web api' })).status, 200);
  const done = await b.op('/projects/delete', { id }, first);
  assert.equal(done.status, 200, done.text);
  assert.equal(count(`DELETE /contract/projects/${id} 204`), 1);
});
