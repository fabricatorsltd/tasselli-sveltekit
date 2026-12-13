// Tasselli 0.34's remembered factor through the Kit's BFF, against the contract host's access policy (contract/tasselli-host/
// Access.cs: a zone over 203.0.113.0/24 and AnyNetwork): the offer and its scope, the grant moved from the host's cookie into
// the Kit's own, its reuse on a later login, the fall back outside the zone, the any-network grant, and the two forget routes.
// The secret is never in the page's reach. From Tasselli 0.34 only; an older host offers nothing.
import { createHmac, randomBytes } from 'node:crypto';
import { afterEach, assert, describe, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable } from '@tasselli/sveltekit-bff/ceremonies';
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
const password = setting('CONTRACT_PASSWORD');
const rememberLogin = 'remember@contract.test';
const rememberUser = '5a7c9e1b-3d5f-4a6c-8e0a-2c4e6a8c0e1a';
const contextCookie = '__Host-app-context';
const rememberedCookie = `${contextCookie}-rf`;
const hostCookie = '__Host-tasselli-rf';
// The address the host's zone covers, one beside it that the zone does not.
const inZone = '203.0.113.10';
const outside = '198.51.100.7';
const stateKey = randomBytes(32).toString('base64url');

const config = defineBffConfig(
  () => ({ publicOrigin, backendOrigin: 'https://api.contract.test', bffSecret, locales: ['en'], baseLocale: 'en', stateDirectory: '/var/lib/contract', stateKey, singleNode: 'true' }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `remember-${Date.now()}-${String(++counter).padStart(6, '0')}`;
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

// The host's own cookie lines, every secret it issued: none of them may be in anything the page can read.
const issued = new Set<string>();

// One browser, at an address the test moves: the BFF, the context cookie and the Kit's remembered factor cookie.
function browser(initial = inZone) {
  let address = initial;
  const exchanges: string[] = [];
  exchanged = exchanges;
  // What the BFF sent the host: the remembered factor header and the body members it must not invent.
  const sent: { path: string; header: string | null; body: Record<string, unknown> | undefined }[] = [];
  const store = memoryContextStore();
  const bff = createBff<null>({
    config,
    store,
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        const headers = new Headers(init?.headers);
        let body: Record<string, unknown> | undefined;
        try {
          body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        } catch {
          body = undefined;
        }
        sent.push({ path: url.pathname, header: headers.get('x-tasselli-remembered-factor'), body });
        const response = await fetch(input, init);
        for (const line of response.headers.getSetCookie()) {
          const match = new RegExp(`^${hostCookie}=([A-Za-z0-9_-]{43});`).exec(line);
          if (match) issued.add(match[1]!);
        }
        exchanges.push(`${init?.method ?? 'GET'} ${url.pathname} ${response.status}`);
        return response;
      },
    }),
    ceremonies: ceremonyTable(),
  });
  let id: string | undefined;
  let csrf: string | undefined;
  const jar = new Map<string, { value: string; options: Record<string, unknown> | undefined }>();
  const writes: { name: string; value: string | undefined }[] = [];

  async function send(handler: (event: any) => Response | Promise<Response>, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const cookies: Record<string, string> = id ? { [contextCookie]: id } : {};
    for (const [name, cookie] of jar) cookies[name] = cookie.value;
    const request = requestEvent({ url: init.url ?? `${publicOrigin}/api/state`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies, clientAddress: address });
    const response = await handler(request);
    for (const write of request.cookieWrites) {
      writes.push({ name: write.name, value: write.value });
      if (write.name === contextCookie) {
        if (write.value) id = write.value;
        continue;
      }
      if (write.value === undefined || write.value === '') jar.delete(write.name);
      else jar.set(write.name, { value: write.value, options: write.options });
    }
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
  const context = async () => {
    if (!id) await state();
    return bff.layer.withContext(requestEvent({ method: 'POST', url: `${publicOrigin}/api/x`, cookies: { [contextCookie]: id! } }), async (held: KitContext<null>) => structuredClone(held));
  };
  const login = () => op('/login/password', { login: rememberLogin, password });
  const sentTo = (path: string) => sent.filter((item) => item.path === path);
  return { op, state, login, context, jar, writes, exchanges, store, sentTo, at: (value: string) => void (address = value) };
}

type Browser = ReturnType<typeof browser>;

// The person's authenticator app, enrolled once for the file.
let authenticator: string | undefined;
async function enrolled(): Promise<string> {
  if (authenticator) return authenticator;
  const b = browser();
  const signedIn = await b.login();
  assert.equal(signedIn.status, 200, signedIn.text);
  assert.equal((await b.op('/reauthentication/password', { password })).status, 200);
  const begun = await b.op('/factors/totp/enrollment', { name: 'Phone' });
  assert.equal(begun.status, 200, begun.text);
  const secret = begun.body.value.sharedSecret as string;
  const done = await b.op('/factors/totp/enrollment/complete', { code: totp(secret, await hostNow()) });
  assert.equal(done.status, 200, done.text);
  assert.equal((await b.op('/session/sign-out')).status, 200);
  return (authenticator = secret);
}

// Signs in with the password and the authenticator app, remembering the device when asked; a later time step each time.
async function withSecondFactor(b: Browser, remember: boolean) {
  const secret = await enrolled();
  const first = await b.login();
  assert.equal(first.body.state.status, 'second-factor-required', first.text);
  const answer = await b.op('/login/second-factor/totp', { code: totp(secret, await hostNow(31)), ...(remember ? { rememberFactor: true } : {}) });
  assert.equal(answer.status, 200, answer.text);
  assert.equal(answer.body.state.status, 'authenticated');
  return answer;
}

// Nothing the page can read holds a secret the host issued: not an answer, not a state, not a cookie value or the context.
async function assertHidden(b: Browser, ...answers: string[]) {
  assert.isAbove(issued.size, 0, 'the host issued a secret to look for');
  const everything = [...answers, JSON.stringify(await b.state()), JSON.stringify(await b.context()), ...b.writes.map((write) => `${write.name}=${write.value}`)].join('\n');
  for (const secret of issued) assert.notInclude(everything, secret);
  for (const secret of issued) for (const record of b.store.records.values()) assert.notInclude(Buffer.from(record.sealed).toString('utf8'), secret);
  assert.deepEqual([...new Set(b.writes.map((write) => write.name))].filter((name) => name !== contextCookie && name !== rememberedCookie), [], 'the browser gets the context cookie and the remembered factor cookie only');
}

describe.skipIf(!serves)('the remembered factor against a Tasselli 0.34 host', () => {
  test('a login inside the zone offers to remember the device there, and the grant moves into the Kit\'s own cookie', async () => {
    const secret = await enrolled();
    const b = browser();
    const first = await b.login();
    assert.equal(first.body.state.status, 'second-factor-required', first.text);
    assert.deepEqual([first.body.state.rememberFactorOffered, first.body.state.rememberFactorScope], [true, 'zone']);
    assert.deepEqual([first.body.value.rememberFactorOffered, first.body.value.rememberFactorScope], [true, 'zone']);
    assert.deepEqual([(await b.state()).rememberFactorScope], ['zone'], 'a reload shows the offer');
    // Left unticked, nothing is issued.
    const unticked = await b.op('/login/second-factor/totp', { code: totp(secret, await hostNow(31)) });
    assert.equal(unticked.status, 200, unticked.text);
    assert.isUndefined(b.jar.get(rememberedCookie));
    assert.equal((await b.op('/session/sign-out')).status, 200);

    const answer = await withSecondFactor(b, true);
    const cookie = b.jar.get(rememberedCookie)!;
    assert.isDefined(cookie, 'the grant is in the Kit\'s cookie');
    assert.include(cookie.options, { path: '/', secure: true, httpOnly: true, sameSite: 'strict' });
    assert.closeTo(cookie.options!.maxAge as number, 7 * 86_400, 120);
    assert.notMatch(cookie.value, /^[A-Za-z0-9_-]{43}$/, 'sealed, not the host\'s secret');
    await assertHidden(b, answer.text);
    // The state of the session that was just signed in says the device is remembered, in the zone, for the lifetime.
    const identity = (await b.state()).identity;
    assert.equal(identity.userId, rememberUser);
    assert.deepEqual(identity.access.rememberedFactor.scope, 'zone');
    assert.equal(identity.access.rememberedFactor.active, true);
    assert.closeTo(Date.parse(identity.access.rememberedFactor.expiresAt), (await hostNow()) + 7 * 86_400_000, 120_000);
    assert.deepEqual(identity.access.relaxations, ['rememberedFactor']);
  });

  test('a later password login from the same device skips the second factor and survives a sign-out of the Kit session', async () => {
    const b = browser();
    await withSecondFactor(b, true);
    assert.equal((await b.op('/session/sign-out')).status, 200);
    assert.isDefined(b.jar.get(rememberedCookie), 'a sign-out keeps the device\'s factor');
    const before = b.exchanges.length;
    const again = await b.login();
    assert.equal(again.status, 200, again.text);
    assert.equal(again.body.state.status, 'authenticated', 'no second factor was asked');
    assert.notInclude(b.exchanges.slice(before), 'POST /auth/identity/login/browser/second-factor/totp 200');
    assert.match(b.sentTo('/auth/identity/login/browser/password').at(-1)!.header ?? '', /^[A-Za-z0-9_-]{43}$/, 'the login presented it in the header');
    assert.notProperty(b.sentTo('/auth/identity/login/browser/password').at(-1)!.body!, 'useRememberedFactor');
    const identity = (await b.state()).identity;
    assert.equal(identity.access.rememberedFactor.active, true);
    assert.equal(identity.session.assurance, 'multiFactor');
    await assertHidden(b, again.text);
  });

  test('outside the zone a zone grant is not honored, the person is asked again and may trust the browser anywhere', async () => {
    const b = browser();
    await withSecondFactor(b, true);
    assert.equal((await b.op('/session/sign-out')).status, 200);
    const zoneGrant = b.jar.get(rememberedCookie)!.value;

    b.at(outside);
    const away = await b.login();
    assert.equal(away.body.state.status, 'second-factor-required', 'a zone grant falls back to the second factor outside it');
    assert.deepEqual([away.body.state.rememberFactorOffered, away.body.state.rememberFactorScope], [true, 'anyNetwork'], 'outside the zone the host offers to trust the browser');
    assert.equal(b.jar.get(rememberedCookie)!.value, zoneGrant, 'the zone grant stays until it is replaced');
    const answer = await b.op('/login/second-factor/totp', { code: totp(await enrolled(), await hostNow(31)), rememberFactor: true });
    assert.equal(answer.status, 200, answer.text);
    assert.notEqual(b.jar.get(rememberedCookie)!.value, zoneGrant, 'the any-network grant replaced it');
    const identity = (await b.state()).identity;
    assert.deepEqual([identity.access.rememberedFactor.active, identity.access.rememberedFactor.scope], [true, 'anyNetwork']);
    assert.deepEqual(identity.access.relaxations, ['rememberedFactor']);
    await assertHidden(b, answer.text);
    assert.equal((await b.op('/session/sign-out')).status, 200);

    // The any-network grant is honored outside the zone, and inside it too.
    for (const where of [outside, '192.0.2.44', inZone]) {
      b.at(where);
      const back = await b.login();
      assert.equal(back.body.state.status, 'authenticated', `a trusted browser signs in from ${where} with no second factor`);
      assert.equal((await b.state()).identity.access.rememberedFactor.scope, 'anyNetwork');
      assert.equal((await b.op('/session/sign-out')).status, 200);
    }
  });

  test('forgetting this device removes the Kit\'s cookie and only that device\'s grant; forgetting all removes every grant', async () => {
    const secret = await enrolled();
    const phone = browser();
    const laptop = browser();
    await withSecondFactor(phone, true);
    await withSecondFactor(laptop, true);
    assert.equal((await phone.op('/session/sign-out')).status, 200);
    assert.equal((await laptop.op('/session/sign-out')).status, 200);

    // The phone signs in with its factor and forgets itself: no proof is asked.
    assert.equal((await phone.login()).body.state.status, 'authenticated');
    const forgot = await phone.op('/remembered-factors/forget');
    assert.equal(forgot.status, 200, forgot.text);
    assert.deepEqual(forgot.body.value, { revoked: 1 });
    assert.isUndefined(phone.jar.get(rememberedCookie), 'the Kit\'s cookie went with it');
    assert.equal(phone.sentTo('/auth/identity/remembered-factors').at(-1)!.header?.length, 43, 'the scoped route was given the grant it revokes');
    assert.equal((await phone.op('/session/sign-out')).status, 200);
    assert.equal((await phone.login()).body.state.status, 'second-factor-required', 'the phone is asked again');
    assert.equal((await laptop.login()).body.state.status, 'authenticated', 'the laptop still has its own grant');

    // Forgetting all asks a multi-factor authentication no older than five minutes, which a remembered session carries as
    // old as its factor: once that time has passed it needs a step-up, then ends the laptop's grant as well.
    await hostNow(330);
    const refused = await laptop.op('/remembered-factors/forget-all');
    assert.deepEqual([refused.status, refused.body.code], [409, 'Bff.StepUpRequired'], refused.text);
    assert.equal((await laptop.op('/step-up/totp')).status, 200);
    assert.equal((await laptop.op('/step-up/totp/complete', { code: totp(secret, await hostNow(31)) })).status, 200);
    const all = await laptop.op('/remembered-factors/forget-all');
    assert.equal(all.status, 200, all.text);
    assert.isAtLeast(all.body.value.revoked as number, 1);
    assert.isUndefined(laptop.jar.get(rememberedCookie));
    assert.equal((await laptop.op('/session/sign-out')).status, 200);
    assert.equal((await laptop.login()).body.state.status, 'second-factor-required');
  });
});

describe.skipIf(serves)('an older host offers nothing to remember', () => {
  test('a second factor offer carries no remember members and the page sees no remembered factor', async () => {
    const b = browser();
    const answer = await b.login();
    assert.equal(answer.status, 200, answer.text);
    const state = await b.state();
    assert.isUndefined(state.rememberFactorOffered);
    assert.isUndefined(state.identity?.access?.rememberedFactor);
    assert.isUndefined(b.jar.get(rememberedCookie));
  });
});
