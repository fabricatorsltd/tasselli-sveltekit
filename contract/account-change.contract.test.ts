// Tasselli 0.36's fresh factor for account changes (RFC 0010) through the Kit's BFF, against a contract host started with
// AccountChange.Mode = FreshFactor (scripts/contract.mjs runs this file alone, on a host of its own, with
// CONTRACT_ACCOUNT_CHANGE=1): the state's rule, the step-up begun with the purpose, one proof for one change, the refusal
// as a step-up refusal that names the purpose, and an account change proof left alone by a write that is no change.
import { createHmac, randomBytes } from 'node:crypto';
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
const requestId = () => `change-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

// RFC 6238 with Tasselli's parameters (SHA-1, 6 digits, 30 seconds).
function totp(secret: string, at: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const char of secret.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(char).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const step = Buffer.alloc(8);
  step.writeBigInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', key).update(step).digest();
  const offset = digest[digest.length - 1]! & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function hostNow(advanceSeconds = 0): Promise<number> {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds }) });
  assert.equal(response.status, 200);
  return Date.parse(((await response.json()) as { now: string }).now);
}

// One browser: the BFF, its context cookie, and what it sent the host (the step-up header and the body).
function browser() {
  const exchanges: string[] = [];
  exchanged = exchanges;
  const sent: { path: string; proof: string | null; body: unknown }[] = [];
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
        sent.push({ path: url.pathname, proof: new Headers(init?.headers).get('x-tasselli-step-up'), body });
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

test('an account change of a FreshFactor host takes a step-up begun for it, once, and the refusal asks for one with the purpose', async () => {
  const b = browser();
  const signedIn = await b.op('/login/password', { login, password });
  assert.equal(signedIn.status, 200, signedIn.text);
  const before = await b.state();
  assert.equal(before.identity.accountChange?.mode, 'freshFactor', JSON.stringify(before.identity.accountChange));
  assert.include(['matchRemoved', 'multiFactor'], before.identity.accountChange.removalLevel);

  // A first factor: the fresh sign-in of a person without one still counts.
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, begun.text);
  const secret = begun.body.value.sharedSecret as string;
  const enrolled = await b.op('/factors/totp/enrollment/complete', { code: totp(secret, await hostNow()) });
  assert.equal(enrolled.status, 200, enrolled.text);

  // With a factor, the session no longer counts: the refusal names the purpose, the level and the method.
  const refused = await b.op('/factors/recovery-codes');
  assert.deepEqual([refused.status, refused.body.code, refused.body.params], [409, 'Bff.StepUpRequired', { purpose: 'accountChange', level: 'multiFactor', methods: 'totp' }], refused.text);

  // The step-up begun with the purpose; its proof serves one change.
  assert.equal((await b.op('/step-up/totp', { purpose: 'accountChange' })).status, 200);
  assert.deepEqual(b.sentTo('/auth/identity/step-up/totp').at(-1)?.body, { purpose: 'accountChange' });
  const proven = await b.op('/step-up/totp/complete', { code: totp(secret, await hostNow(31)) });
  assert.equal(proven.status, 200, proven.text);
  assert.equal((await b.state()).stepUpProof?.purpose, 'accountChange');
  const codes = await b.op('/factors/recovery-codes');
  assert.equal(codes.status, 200, codes.text);
  assert.isAbove(codes.body.value.codes.length, 0);
  const again = await b.op('/factors/recovery-codes');
  assert.deepEqual([again.status, again.body.code, again.body.params?.purpose], [409, 'Bff.StepUpRequired', 'accountChange'], again.text);
  assert.isNull(b.sentTo('/auth/identity/factors/recovery-codes').at(-1)?.proof, 'the spent proof is not sent twice');

  // A plain step-up proof does not authorize a change: refused unspent, and a step-up is asked again.
  assert.equal((await b.op('/step-up/totp')).status, 200);
  assert.deepEqual(b.sentTo('/auth/identity/step-up/totp').at(-1)?.body, {});
  assert.equal((await b.op('/step-up/totp/complete', { code: totp(secret, await hostNow(31)) })).status, 200);
  const plain = await b.op('/factors/recovery-codes');
  assert.deepEqual([plain.status, plain.body.code], [409, 'Bff.StepUpRequired'], plain.text);

  // An account change proof stays held through a step-up write that is no change (an unlink, whatever the host answers
  // it), and then changes the password. A session revocation would not do: it moves the session version the proof is
  // bound to.
  assert.equal((await b.op('/step-up/totp', { purpose: 'accountChange' })).status, 200);
  assert.equal((await b.op('/step-up/totp/complete', { code: totp(secret, await hostNow(31)) })).status, 200);
  await b.op('/login-providers/remove', { providerId: 'stub' });
  assert.lengthOf(b.sentTo('/auth/identity/login-providers/stub'), 1);
  assert.isNull(b.sentTo('/auth/identity/login-providers/stub')[0]!.proof);
  assert.equal((await b.state()).stepUpProof?.purpose, 'accountChange');
  const changed = await b.op('/password/change', { currentPassword: password, newPassword: `${password}-changed` });
  assert.equal(changed.status, 200, changed.text);
  assert.isString(b.sentTo('/auth/identity/password').at(-1)?.proof);
});
