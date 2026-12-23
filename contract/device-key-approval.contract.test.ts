// Tasselli 0.39's QR approval with the device key (RFC 0011) through the Kit's BFF, against a contract host that registers
// it (scripts/contract.mjs runs this file alone, on a host of its own, with CONTRACT_DEVICE_KEY_APPROVAL=1). The test is
// the phone too: a native session with a P-256 key of its own, which opens, approves and refuses what the browser shows.
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { afterEach, assert, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import { memoryContextStore, requestEvent } from '@tasselli/sveltekit-bff/testing';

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

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `approval-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

// One browser: the BFF, its context cookie, and what it sent the host.
function browser() {
  const exchanges: string[] = [];
  exchanged = exchanges;
  const sent: { path: string; body: any }[] = [];
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        let body: unknown;
        try {
          body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        } catch {
          body = undefined;
        }
        sent.push({ path: url.pathname, body });
        const response = await fetch(input, init);
        exchanges.push(`${init?.method ?? 'GET'} ${url.pathname} ${response.status}`);
        return response;
      },
    }),
    ceremonies: ceremonyTable(),
  });
  let id: string | undefined;
  let csrf: string | undefined;
  async function send(handler: (event: any) => Response | Promise<Response>, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const request = requestEvent({ url: init.url ?? `${publicOrigin}/api/state`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { [contextCookie]: id } : {} });
    const response = await handler(request);
    for (const write of request.cookieWrites) if (write.name === contextCookie && write.value) id = write.value;
    return response;
  }
  async function state() {
    const body = await (await send(bff.getState)).json();
    csrf = body.csrf;
    return body;
  }
  async function op(path: string, body: unknown = {}) {
    if (!csrf) await state();
    const response = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId() },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : undefined;
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json, text };
  }
  const sentTo = (path: string) => sent.filter((item) => item.path === path);
  return { op, state, sentTo };
}

// The app: signed in as the native client `ios`, with its device key enrolled as the person's only factor.
async function phone() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  let binding: string | undefined;
  let access: string | undefined;
  async function call(path: string, body: unknown = {}): Promise<any> {
    const response = await fetch(`${backend}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bff-secret': bffSecret, ...(binding ? { 'x-session-binding': binding } : {}), ...(access ? { authorization: `Bearer ${access}` } : {}) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    exchanged.push(`phone POST ${path} ${response.status}`);
    assert.isTrue(response.ok, `${path} ${response.status} ${text}`);
    const answer = text ? JSON.parse(text) : undefined;
    return answer?.value ?? answer;
  }
  const signed = (message: string) => sign('sha256', Buffer.from(message, 'base64url'), { key: privateKey, dsaEncoding: 'der' }).toString('base64url');
  binding = (await call('/auth/session/native/ios/context')).binding;
  const grant = await call('/auth/identity/login/native/password', { login, password, requestId: randomBytes(32).toString('base64url') });
  assert.equal(grant.status, 'signedIn');
  ({ binding, accessToken: access } = grant);
  const begun = await call('/auth/identity/factors/device-keys/enrollment', { name: 'Phone' });
  const { keyId } = await call('/auth/identity/factors/device-keys/enrollment/complete', {
    challengeId: begun.challengeId,
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    signature: signed(begun.message),
  });
  const approvals = '/auth/identity/device-key-approvals';
  return {
    open: (approvalId: string) => call(`${approvals}/open`, { approvalId }),
    refuse: (approvalId: string) => call(`${approvals}/refuse`, { approvalId, reason: 'cancelled' }),
    async approve(approvalId: string, number: string) {
      const { message } = await call(`${approvals}/begin`, { approvalId, keyId, number });
      await call(`${approvals}/complete`, { approvalId, signature: signed(message) });
    },
  };
}

test('the app approves a sign-in and an account change of the browser, and refuses a step-up', async () => {
  const app = await phone();
  const b = browser();
  const signIn = '/login/second-factor/device-key-approval';
  const stepUp = '/step-up/device-key-approval';

  const asked = await b.op('/login/password', { login, password });
  assert.deepEqual([asked.status, asked.body.state.status], [200, 'second-factor-required'], asked.text);
  assert.include(asked.body.state.methods, 'deviceKeyApproval');

  const code = await b.op(signIn);
  assert.equal(code.status, 200, code.text);
  const { approvalId, link, number } = code.body.value;
  assert.equal(link, `https://phone.contract.test/approve#${approvalId}`);
  const poll = (path: string, id: string) => b.op(`${path}/complete`, { approvalId: id });
  const pending = await poll(signIn, approvalId);
  assert.deepEqual([pending.status, pending.body.value.status], [202, 'pending'], pending.text);
  assert.equal((await app.open(approvalId)).purpose, 'sign-in');
  const opened = await poll(signIn, approvalId);
  assert.deepEqual([opened.status, opened.body.value.status], [202, 'opened'], opened.text);
  await app.approve(approvalId, number);
  const signedIn = await poll(signIn, approvalId);
  assert.deepEqual([signedIn.status, signedIn.body.state.status], [200, 'authenticated'], signedIn.text);
  const ids = b.sentTo('/auth/identity/login/browser/second-factor/device-key-approval/complete').map((item) => item.body.requestId);
  assert.lengthOf([...new Set(ids)], 1, 'one request id for every poll of a code');
  assert.deepEqual((await b.state()).identity.stepUp.methods, ['deviceKeyApproval']);

  // A change asks for the approval by name, and one begun for it serves it.
  const refused = await b.op('/factors/recovery-codes');
  assert.deepEqual([refused.status, refused.body.code, refused.body.params], [409, 'Bff.StepUpRequired', { purpose: 'accountChange', level: 'multiFactor', methods: 'deviceKeyApproval' }], refused.text);
  const change = (await b.op(stepUp, { purpose: 'accountChange' })).body.value;
  await app.open(change.approvalId);
  await app.approve(change.approvalId, change.number);
  const proven = await poll(stepUp, change.approvalId);
  assert.equal(proven.status, 200, proven.text);
  assert.equal((await b.state()).stepUpProof?.purpose, 'accountChange');
  const codes = await b.op('/factors/recovery-codes');
  assert.equal(codes.status, 200, codes.text);

  // A refusal in the app ends the code.
  const other = (await b.op(stepUp)).body.value;
  await app.open(other.approvalId);
  await app.refuse(other.approvalId);
  const ended = await poll(stepUp, other.approvalId);
  assert.deepEqual([ended.status, ended.body.code], [409, 'Authentication.ApprovalRefused'], ended.text);
});
