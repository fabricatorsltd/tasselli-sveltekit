// Tasselli 0.30's email confirmation through the Kit's BFF, against a host built from a local 0.30 feed (scripts/contract.mjs
// with TASSELLI_SOURCE or TASSELLI_VERSION). CONTRACT_EMAIL_MODE says how this host is configured: numeric or
// alphanumeric codes, links, or restricted sessions. Every mail is synthetic and kept in the host's memory.
import { randomBytes } from 'node:crypto';
import { afterEach, assert, describe, test } from 'vitest';
import { createBff } from '@tasselli/sveltekit-bff';
import { ceremonyTable, emailConfirmationCode, emailConfirmationCodeOperations as operations } from '@tasselli/sveltekit-bff/ceremonies';
import { defineBffConfig } from '@tasselli/sveltekit-bff/config';
import type { KitContext } from '@tasselli/sveltekit-bff/context';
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
const mode = setting('CONTRACT_EMAIL_MODE');
const contextCookie = '__Host-app-context';
const identity = '/auth/identity/email-confirmation';
const stateKey = randomBytes(32).toString('base64url');

const config = defineBffConfig(
  () => ({
    publicOrigin,
    backendOrigin: 'https://api.contract.test',
    bffSecret,
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/contract',
    stateKey,
    singleNode: 'true',
  }),
  { sealedContext: true },
);

let counter = 0;
const requestId = () => `email-${Date.now()}-${String(++counter).padStart(6, '0')}`;
let exchanged: string[] = [];

// One browser: the BFF with the email confirmation entries, its context cookie and synchronizer token.
function browser(options: { resendAfterSeconds?: number } = {}) {
  const exchanges: string[] = [];
  exchanged = exchanges;
  const bff = createBff<null>({
    config,
    store: memoryContextStore(),
    send: () => ({
      origin: backend,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await fetch(input, init);
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        const code = response.status >= 400 ? (/"code":"([^"]+)"/.exec(await response.clone().text())?.[1] ?? '') : '';
        exchanges.push(`${init?.method ?? 'GET'} ${path} ${response.status} ${code}`.trim());
        return response;
      },
    }),
    ceremonies: ceremonyTable({ enable: ['/login/password'], entries: emailConfirmationCode({ resendAfterSeconds: options.resendAfterSeconds ?? 0 }) }),
  });
  let id: string | undefined;
  let csrf: string | undefined;

  async function send(handler: (event: any) => Response | Promise<Response>, init: { url?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
    const event = requestEvent({ url: init.url ?? `${publicOrigin}/api/state`, method: init.method ?? 'GET', headers: init.headers, body: init.body, cookies: id ? { [contextCookie]: id } : {} });
    const response = await handler(event);
    const write = event.cookieWrites.filter((item) => item.name === contextCookie).at(-1);
    if (write?.value) id = write.value;
    return response;
  }

  async function op(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
    if (!csrf) csrf = (await (await send(bff.getState)).json()).csrf;
    const response = await send(bff.operation(path), {
      method: 'POST',
      url: `${publicOrigin}/api${path}`,
      headers: { origin: publicOrigin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-app-csrf': csrf!, 'x-app-request-id': requestId(), ...headers },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    if (json?.state?.csrf) csrf = json.state.csrf;
    return { status: response.status, body: json, headers: response.headers };
  }

  const context = async () => bff.layer.withContext(requestEvent({ cookies: { [contextCookie]: id! } }), async (value: KitContext<null>) => structuredClone(value));

  // A call straight to the host with this browser's backend session, as a client that skips the Kit would make.
  async function direct(path: string, body: unknown, backendCsrf: string | null) {
    const held = await context();
    const cookie = Object.entries(held.cookies).map(([name, item]) => `${name}=${item.value}`).join('; ');
    const response = await fetch(`${backend}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bff-secret': bffSecret, origin: publicOrigin, cookie, ...(backendCsrf === null ? {} : { 'x-session-csrf': backendCsrf }) },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, code: /"code":"([^"]+)"/.exec(text)?.[1] };
  }

  async function signIn() {
    const answer = await op('/login/password', { login, password });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer;
  }

  return { op, context, direct, signIn, exchanges };
}

// Test control of the host: the main person's pending address and the synthetic outbox.
async function pending(address: string) {
  const response = await fetch(`${backend}/contract/test/email-confirmation/pending`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address }) });
  assert.equal(response.status, 204);
}

type Mail = { mode: string; code: string | null; displayCode: string | null; token: string | null };
async function outbox(address: string): Promise<Mail[]> {
  const response = await fetch(`${backend}/contract/test/email-confirmation/outbox?to=${encodeURIComponent(address)}`);
  assert.equal(response.status, 200);
  return response.json();
}

async function confirmedAddresses(): Promise<string[]> {
  return (await fetch(`${backend}/contract/test/email-confirmation/confirmed`)).json();
}

async function advanceHostClock(seconds: number) {
  const response = await fetch(`${backend}/contract/test/clock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ advanceSeconds: seconds }) });
  assert.equal(response.status, 200);
}

// Password sign-ins count against the account's login limit, which the other contract tests of this run need too: the
// cases share one signed-in browser.
let shared: ReturnType<typeof browser> | undefined;
async function person() {
  if (!shared) {
    shared = browser();
    await shared.signIn();
  }
  exchanged = shared.exchanges;
  return shared;
}

let addresses = 0;
const newAddress = () => `pending-${Date.now()}-${++addresses}@contract.test`;

// Requests a code and checks that exactly one more mail reached the outbox, so a silent throttle fails here.
async function requestCode(b: ReturnType<typeof browser>, address: string, path: string = operations.request): Promise<Mail> {
  const before = (await outbox(address)).length;
  const answer = await b.op(path);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  const mails = await outbox(address);
  assert.equal(mails.length, before + 1, 'one mail per request');
  return { ...mails.at(-1)!, ...{ answer: answer.body.value } } as Mail & { answer: unknown };
}

const wrongCode = (code: string) => code.slice(0, 5) + (code[5] === '0' ? '1' : '0');

afterEach((context) => {
  if (context.task.result?.state === 'fail') console.error(`upstream exchanges:\n${exchanged.join('\n')}`);
});

describe.runIf(mode === 'numeric' || mode === 'alphanumeric')(`email confirmation by ${mode} code`, () => {
  test('a requested code confirms once, typed with and without its separator; the challenge id never reaches the browser', async () => {
    for (const typed of [(mail: Mail) => mail.displayCode!, (mail: Mail) => mail.code!, (mail: Mail) => mail.displayCode!.replace(' ', '-').toLowerCase()]) {
      const b = await person();
      const address = newAddress();
      await pending(address);
      const mail = (await requestCode(b, address)) as Mail & { answer: Record<string, unknown> };
      assert.equal(mail.mode, 'code');
      assert.match(mail.code!, mode === 'numeric' ? /^[0-9]{6}$/ : /^[A-Z0-9]{6}$/);
      assert.equal(mail.displayCode, `${mail.code!.slice(0, 3)} ${mail.code!.slice(3)}`);
      assert.deepEqual(Object.keys(mail.answer).sort(), ['codeFormat', 'expiresAt', 'mode', 'resendAt']);
      assert.deepEqual([mail.answer.mode, mail.answer.codeFormat], ['code', mode]);
      const held = await b.context();
      assert.match(held.emailConfirmation?.challengeId ?? '', /^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
      const done = await b.op(operations.code, { code: typed(mail) });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.deepEqual(done.body.value, { confirmed: true, address });
      assert.include(await confirmedAddresses(), address);
      assert.isUndefined((await b.context()).emailConfirmation, 'the challenge leaves the context on success');
      assert.notInclude(JSON.stringify(done.body), held.emailConfirmation!.challengeId!);
    }
  });

  test('a wrong code keeps the challenge; five wrong codes exhaust it and the next try needs a new code', async () => {
    const b = await person();
    const mark = b.exchanges.length;
    const address = newAddress();
    await pending(address);
    const mail = await requestCode(b, address);
    for (let attempt = 1; attempt <= 5; attempt++) {
      const wrong = await b.op(operations.code, { code: wrongCode(mail.code!) });
      assert.deepEqual([wrong.status, wrong.body.code], [400, 'Authentication.EmailConfirmationWrongCode'], `attempt ${attempt}`);
    }
    const exhausted = await b.op(operations.code, { code: mail.code! });
    assert.deepEqual([exhausted.status, exhausted.body.code], [400, 'Authentication.EmailConfirmationExhausted'], 'even the right code is refused once the attempts are spent');
    const after = await b.op(operations.code, { code: mail.code! });
    assert.deepEqual([after.status, after.body.code], [409, 'Bff.ChallengeExpired']);
    assert.equal(b.exchanges.slice(mark).filter((line) => line.includes(`${identity}/code`)).length, 6, 'the last try reached no backend');
    assert.notInclude(await confirmedAddresses(), address);
  });

  test('a malformed code is refused by the Kit and spends no attempt', async () => {
    const b = await person();
    const mark = b.exchanges.length;
    const address = newAddress();
    await pending(address);
    const mail = await requestCode(b, address);
    for (const code of ['12345', `${mail.code}7`, '\uFF11\uFF12\uFF13\uFF14\uFF15\uFF16', ...(mode === 'alphanumeric' ? ['\u0131bc123', 'abcd\uFB01'] : []), ...(mode === 'numeric' ? ['ABCDEF'] : [])]) {
      const refused = await b.op(operations.code, { code });
      assert.deepEqual([refused.status, refused.body.code], [400, 'Bff.InvalidInput'], code);
    }
    assert.equal(b.exchanges.slice(mark).filter((line) => line.includes(`${identity}/code`)).length, 0);
    assert.equal((await b.op(operations.code, { code: mail.code! })).status, 200);
  });

  test('a resend voids the previous code and challenge', async () => {
    const b = await person();
    const address = newAddress();
    await pending(address);
    const first = await requestCode(b, address);
    const firstChallenge = (await b.context()).emailConfirmation!.challengeId!;
    const second = await requestCode(b, address, operations.resend);
    assert.notEqual((await b.context()).emailConfirmation!.challengeId, firstChallenge, 'the BFF holds the new challenge');
    if (first.code !== second.code) {
      const old = await b.op(operations.code, { code: first.code! });
      assert.deepEqual([old.status, old.body.code], [400, 'Authentication.EmailConfirmationWrongCode'], 'the old code does not match the new challenge');
    }
    const held = await b.context();
    const oldChallenge = await b.direct(`${identity}/code`, { challengeId: firstChallenge, code: first.code }, held.backendCsrf!);
    assert.deepEqual([oldChallenge.status, oldChallenge.code], [400, 'Authentication.InvalidProof'], 'the old challenge is void at the host');
    const done = await b.op(operations.code, { code: second.code! });
    assert.equal(done.status, 200, JSON.stringify(done.body));
  });

  test('an expired code is refused and needs a new one', async () => {
    const b = await person();
    const address = newAddress();
    await pending(address);
    const mail = await requestCode(b, address);
    await advanceHostClock(150);
    const expired = await b.op(operations.code, { code: mail.code! });
    assert.deepEqual([expired.status, expired.body.code], [400, 'Authentication.EmailConfirmationExpired']);
    assert.isUndefined((await b.context()).emailConfirmation);
    const fresh = await requestCode(b, address);
    assert.equal((await b.op(operations.code, { code: fresh.code! })).status, 200);
  });

  test('a replay after the confirmation reaches no backend through the Kit, and the host refuses it as used', async () => {
    const b = await person();
    const mark = b.exchanges.length;
    const address = newAddress();
    await pending(address);
    const mail = await requestCode(b, address);
    const challengeId = (await b.context()).emailConfirmation!.challengeId!;
    assert.equal((await b.op(operations.code, { code: mail.code! })).status, 200);
    const replay = await b.op(operations.code, { code: mail.code! });
    assert.deepEqual([replay.status, replay.body.code], [409, 'Bff.ChallengeExpired']);
    assert.equal(b.exchanges.slice(mark).filter((line) => line.includes(`${identity}/code`)).length, 1);
    const held = await b.context();
    const direct = await b.direct(`${identity}/code`, { challengeId, code: mail.code }, held.backendCsrf!);
    assert.deepEqual([direct.status, direct.code], [409, 'Authentication.EmailConfirmationUsed']);
  });

  test('without its CSRF token the host refuses the session (missing or another session\'s), and the Kit refuses a write without its own', async () => {
    const b = await person();
    const other = browser();
    await other.signIn();
    const address = newAddress();
    await pending(address);
    for (const token of [null, (await other.context()).backendCsrf!]) {
      const refused = await b.direct(`${identity}/request`, {}, token);
      assert.deepEqual([refused.status, refused.code], [401, 'Authentication.InvalidSession'], String(token));
    }
    assert.equal((await outbox(address)).length, 0, 'nothing was mailed');
    const kit = await b.op(operations.request, {}, { 'x-app-csrf': 'x'.repeat(43) });
    assert.deepEqual([kit.status, kit.body.code], [403, 'Bff.CsrfRejected']);
    assert.equal((await outbox(address)).length, 0);
  });

  test('a resend before the cooldown answers 429 and reaches no backend', async () => {
    const b = browser({ resendAfterSeconds: 30 });
    await b.signIn();
    const address = newAddress();
    await pending(address);
    await requestCode(b, address);
    const early = await b.op(operations.resend);
    assert.deepEqual([early.status, early.body.code, early.headers.get('retry-after')], [429, 'Bff.ResendTooSoon', '30']);
    assert.equal((await outbox(address)).length, 1);
  });

  test('a request without a pending address answers like a sent one and mails nothing', async () => {
    const b = await person();
    await pending('');
    const answer = await b.op(operations.request);
    assert.equal(answer.status, 200);
    assert.deepEqual([answer.body.value.mode, answer.body.value.codeFormat], ['code', mode]);
    const refused = await b.op(operations.code, { code: mode === 'numeric' ? '123456' : 'ABC123' });
    assert.deepEqual([refused.status, refused.body.code], [400, 'Authentication.InvalidProof'], 'the unsent challenge redeems nothing');
  });
});

describe.runIf(mode === 'link')('email confirmation by link', () => {
  test('a request holds no challenge; the link posted explicitly confirms once, and a replay or an expired link is refused alike', async () => {
    const b = await person();
    const address = newAddress();
    await pending(address);
    const mail = (await requestCode(b, address)) as Mail & { answer: Record<string, unknown> };
    assert.equal(mail.mode, 'link');
    assert.deepEqual([mail.answer.mode, mail.answer.codeFormat], ['link', undefined]);
    assert.isUndefined((await b.context()).emailConfirmation?.challengeId);
    const code = await b.op(operations.code, { code: '123456' });
    assert.deepEqual([code.status, code.body.code], [409, 'Bff.ChallengeExpired']);
    const done = await b.op(operations.link, { token: mail.token! });
    assert.deepEqual([done.status, done.body.value], [200, { confirmed: true, address }]);
    const replay = await b.op(operations.link, { token: mail.token! });
    assert.deepEqual([replay.status, replay.body.code], [400, 'Authentication.InvalidProof']);
    const malformed = await b.op(operations.link, { token: 'not-a-link' });
    assert.deepEqual([malformed.status, malformed.body.code], [400, 'Authentication.InvalidProof']);

    const later = newAddress();
    await pending(later);
    const second = await requestCode(b, later);
    await advanceHostClock(6 * 60);
    const expired = await b.op(operations.link, { token: second.token! });
    assert.deepEqual([expired.status, expired.body.code], [400, 'Authentication.InvalidProof']);
    assert.notInclude(await confirmedAddresses(), later);
  });
});

describe.runIf(mode === 'restricted')('email confirmation in a restricted session', () => {
  test('a password-change-required session is refused by the host on every route, and nothing is mailed', async () => {
    const b = browser();
    const signedIn = await b.signIn();
    assert.equal(signedIn.body.state.identity?.session.restriction?.kind, 'passwordChangeRequired', JSON.stringify(signedIn.body.state));
    const address = newAddress();
    await pending(address);
    const request = await b.op(operations.request);
    assert.deepEqual([request.status, request.body.code], [403, 'Authentication.SessionRestricted']);
    const link = await b.op(operations.link, { token: `${'s'.repeat(21)}g.${'t'.repeat(42)}w` });
    assert.deepEqual([link.status, link.body.code], [403, 'Authentication.SessionRestricted']);
    assert.isUndefined((await b.context()).emailConfirmation);
    assert.equal((await outbox(address)).length, 0);
  });
});
