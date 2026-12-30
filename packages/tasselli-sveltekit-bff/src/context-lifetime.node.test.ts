/// <reference types="node" />
import { mkdtemp, readdir, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, defineProductContext, namespacedStore, type ContextStore, type KitContext } from './context.ts';
import { ContextStoreObject, durableObjectContextStore, type ContextObjectNamespace } from './context-durable-object.ts';
import { fileContextStore, type FileContextStore } from './context-file-store.ts';
import { createBff, type BffOptions } from './index.ts';
import { seal } from '../../tasselli-bff/src/internal/crypto.ts';
import { recordName } from '../../tasselli-bff/src/internal/record-name.ts';
import { sealedContext, type SessionStrategy } from './session.ts';
import {
  fakeSend,
  memoryContextStore,
  requestEvent,
  tasselliAuthenticationState,
  tasselliCookie,
  tasselliErrorResponse,
  tasselliGrantCookies,
  tasselliLoginSecondFactor,
  tasselliLoginSignedIn,
  tasselliSessionContext,
  tasselliSessionErrorResponse,
  tasselliSessionResponse,
  tasselliSuccessResponse,
} from './testing.ts';

// How long each store keeps a record: hours for a browser without a session, the store's own time for any other. Node
// only: the clock is a fake one, and the Durable Object runs on a storage of the test (its alarm on a real one is in
// context-durable-object.workers.test.ts).

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const stateKey = 'q'.padEnd(43, '01234');
const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey,
    singleNode: 'true',
  }),
  { sealedContext: true },
);

type Basket = { items: string[]; theme: string | null };
const basket = defineProductContext<Basket>({
  initial: () => ({ items: [], theme: null }),
  validate: (value) => (value && typeof value === 'object' && Array.isArray((value as Basket).items) ? (value as Basket) : undefined),
  // The items of a person survive a sign-out on purpose; an expiry drops them.
  on: { signOut: (state) => ({ items: state.items, theme: null }), noSession: (state) => state, signIn: (state) => state },
});

interface Shelf {
  store: ContextStore;
  /** When each stored record is due, in ms from now. */
  due(): Promise<number[]>;
  /** Lets the store delete what is due, until `left` records are left. */
  sweep(left: number): Promise<void>;
  close(): Promise<void>;
}

async function files(): Promise<Shelf> {
  const directory = await mkdtemp(join(tmpdir(), 'kit-lifetime-'));
  let store: FileContextStore = fileContextStore({ directory });
  const names = async () => (await readdir(directory)).filter((name) => name.endsWith('.sealed'));
  // The file system dates a file by its own clock: a file written just now is dated by the clock of the test instead.
  const dated = async <T>(result: T): Promise<T> => {
    for (const name of await names()) {
      const path = join(directory, name);
      // The walk may remove a file meanwhile.
      const written = (await stat(path).catch(() => undefined))?.mtimeMs ?? 0;
      if (Math.abs(written - vi.getRealSystemTime()) < minute) await utimes(path, Date.now() / 1000, Date.now() / 1000);
    }
    return result;
  };
  return {
    store: {
      singleNode: true,
      read: (id) => store.read(id),
      write: async (...args) => dated(await store.write(...args)),
      rotate: async (...args) => dated(await store.rotate(...args)),
      remove: (id) => store.remove(id),
    },
    due: async () => Promise.all((await names()).map(async (name) => (await stat(join(directory, name))).mtimeMs + 31 * day - Date.now())),
    async sweep(left) {
      // Another process on the directory, as after a restart: its first read walks it.
      await store.close();
      store = fileContextStore({ directory });
      await store.read('x'.repeat(43));
      // The walk of a few files is over long before this when nothing is due.
      await new Promise((resolve) => setTimeout(resolve, 100));
      for (let attempt = 0; attempt < 500 && (await names()).length > left; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.lengthOf(await names(), left);
    },
    async close() {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function objects(): Promise<Shelf> {
  const held = new Map<string, { object: ContextStoreObject; data: Map<string, unknown>; alarm: number | undefined }>();
  const namespace: ContextObjectNamespace = {
    idFromName: (name) => name,
    get(id: never) {
      let entry = held.get(id);
      if (!entry) {
        const data = new Map<string, unknown>();
        const storage = {
          get: async (key: string) => data.get(key),
          put: async (key: string, value: unknown) => void data.set(key, value),
          deleteAll: async () => data.clear(),
          setAlarm: async (time: number) => void (entry!.alarm = time),
          deleteAlarm: async () => void (entry!.alarm = undefined),
        };
        held.set(id, (entry = { object: new ContextStoreObject({ storage }), data, alarm: undefined }));
      }
      const { object } = entry;
      return { fetch: (input: string, init?: RequestInit) => object.fetch(new Request(input, init)) };
    },
  };
  const live = () => [...held.values()].filter((entry) => entry.data.size > 0);
  return {
    store: durableObjectContextStore(namespace),
    due: async () => live().map((entry) => entry.alarm! - Date.now()),
    async sweep(left) {
      for (const entry of live()) {
        if (entry.alarm === undefined || entry.alarm > Date.now()) continue;
        entry.alarm = undefined;
        await entry.object.alarm();
      }
      assert.lengthOf(live(), left);
    },
    close: async () => undefined,
  };
}

const prefix = '__Host-tasselli-';
const binding = (value = 'binding-1') => tasselliCookie(`${prefix}client`, value, { maxAge: 30 * 86_400 });
const bound = () => tasselliSessionResponse(tasselliSessionContext({ csrfToken: 'csrf-1' }), { cookies: [binding()] });
const withCookies = (value: unknown, cookies: string[]) => {
  const headers = new Headers();
  for (const line of cookies) headers.append('set-cookie', line);
  return tasselliSuccessResponse(value, { headers });
};
const grant = () => withCookies(tasselliLoginSignedIn({ csrfToken: 'csrf-2' }), tasselliGrantCookies({ client: 'binding-2' }));
const refused = () => tasselliErrorResponse('Authentication.InvalidCredentials', { status: 401 });

type Answer = () => Response;
function serve(store: ContextStore, answers: Record<string, Answer>, options: Partial<BffOptions<Basket>> = {}) {
  const fake = fakeSend(async (request) => {
    const path = new URL(request.url).pathname;
    const answer = { '/auth/session/browser/context': bound, '/auth/identity/state': () => tasselliSuccessResponse(tasselliAuthenticationState()), ...answers }[path];
    if (!answer) throw new Error(`unexpected ${path}`);
    return answer();
  });
  const bff = createBff<Basket>({ config, store, product: basket, send: fake.send, ...options });
  let count = 0;
  function browser() {
    let id: string | undefined;
    let csrf = '';
    const send = async <T>(init: Parameters<typeof requestEvent>[0], handler: (event: any) => Promise<T> | T): Promise<T> => {
      const event = requestEvent({ ...init, cookies: id ? { '__Host-app-context': id } : {} });
      const result = await handler(event);
      id = event.cookieWrites.filter((write) => write.name === '__Host-app-context').at(-1)?.value ?? id;
      return result;
    };
    const state = async () => {
      const body = await (await send({ url: 'https://app.example/api/state' }, bff.getState)).json();
      csrf = body.csrf;
      return body;
    };
    const post = async (path: string, body: unknown = {}) => {
      if (!csrf) await state();
      const headers = { origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': `request-${String(++count).padStart(12, '0')}` };
      const response = await send({ url: `https://app.example/api${path}`, method: 'POST', headers, body: JSON.stringify(body) }, bff.operation(path));
      const answer = await response.json();
      csrf = answer.state?.csrf ?? csrf;
      return { status: response.status, body: answer };
    };
    return {
      state,
      post,
      login: () => post('/login/password', { login: 'ann', password: 'a password' }),
      change: (action: (context: KitContext<Basket>) => void) => send({ method: 'POST' }, (event) => bff.layer.withContext(event, async (context) => action(context))),
      adopt: (known: string) => void (id = known),
      id: () => id!,
    };
  }
  return { bff, browser, calls: () => fake.calls.map((request) => new URL(request.url).pathname) };
}

async function keptFor(shelf: Shelf, expected: number, what: string) {
  const due = await shelf.due();
  assert.lengthOf(due, 1, what);
  assert.closeTo(due[0]!, expected, minute / 10, what);
}

beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
afterEach(() => void vi.useRealTimers());

describe.each([['files', files], ['Durable Objects', objects]] as const)('%s', (_name, open) => {
  let shelf: Shelf;
  beforeEach(async () => void (shelf = await open()));
  afterEach(() => shelf.close());

  test('the record of a browser that did not sign in is deleted 4 hours after its last write, and the open page still signs in', async () => {
    let answer: Answer = refused;
    const { browser } = serve(shelf.store, { '/auth/identity/login/browser/password': () => answer() });
    const visitor = browser();
    await visitor.state();
    assert.deepEqual(await shelf.due(), [], 'a page that is only read leaves no record');
    assert.strictEqual((await visitor.login()).status, 401);
    await keptFor(shelf, 4 * hour, 'after a refused login');
    vi.advanceTimersByTime(3 * hour);
    assert.strictEqual((await visitor.login()).status, 401);
    await keptFor(shelf, 4 * hour, 'a write starts the time again');
    vi.advanceTimersByTime(4 * hour - minute);
    await shelf.sweep(1);
    vi.advanceTimersByTime(2 * minute);
    await shelf.sweep(0);
    answer = grant;
    const signedIn = await visitor.login();
    assert.strictEqual(signedIn.status, 200, 'the token of the page left open is still good');
    assert.strictEqual(signedIn.body.state.status, 'authenticated');
    await keptFor(shelf, 31 * day, 'the session');
  });

  test('a visitor who comes back after that time is served, also while the store deletes the record', async () => {
    const { browser } = serve(shelf.store, {
      '/auth/identity/login/browser/password': grant,
      '/auth/session/browser/logout': () => new Response(null, { status: 204 }),
      '/auth/identity/login/browser/email-link': refused,
    });
    for (let round = 0; round < 40; round++) {
      const person = browser();
      await person.login();
      assert.strictEqual((await person.post('/session/sign-out')).status, 200);
      const visitor = browser();
      assert.strictEqual((await visitor.post('/login/email-link', { login: 'ann' })).status, 401);
      vi.advanceTimersByTime(4 * hour + minute);
      // The first request of either starts the walk of the directory that removes the record it asks for.
      const [first, second] = round % 2 ? [person, visitor] : [visitor, person];
      assert.strictEqual((await first.state()).status, 'anonymous', `the page, round ${round}`);
      assert.strictEqual((await second.login()).body.state?.status, 'authenticated', `the sign-in, round ${round}`);
      assert.strictEqual((await second.state()).status, 'authenticated');
      await second.post('/session/sign-out');
      vi.advanceTimersByTime(4 * hour + minute);
    }
  });

  test('a record lives at least as long as what it holds without a session', async () => {
    const { browser } = serve(shelf.store, {});
    const cookie = (left?: number) => ({ value: 'v', path: '/', ...(left === undefined ? {} : { expiresAt: Date.now() + left }) });
    const cases: [string, number, (context: KitContext<Basket>) => void][] = [
      ['the binding', 4 * hour, (context) => void (context.cookies[`${prefix}client`] = cookie(30 * day))],
      ['the binding of a session that ended', 4 * hour, (context) => void (context.cookies[`${prefix}client`] = cookie())],
      ['the subject last signed in', 4 * hour, (context) => void (context.subject = 'someone')],
      ['the cookies and the flow of a provider', 4 * hour, (context) => {
        context.cookies['__Host-tasselli.oidc.flow'] = cookie(15 * minute);
        context.pending = { kind: 'oidc', expiresAt: Date.now() + 5 * minute };
      }],
      ['a pending second factor', 4 * hour, (context) => void (context.pending = { kind: 'second-factor', expiresAt: Date.now() + 5 * minute })],
      ['how the last flow ended', 4 * hour, (context) => void Object.assign(context, { flowError: 'Bff.FlowExpired', oidcOutcome: { provider: 'google', outcome: 'failed', expiresAt: Date.now() + 5 * minute } })],
      ['a login to repeat', 4 * hour, (context) => void (context.loginRetry = { expiresAt: Date.now() + minute })],
      ['an email code', 4 * hour, (context) => void (context.emailConfirmation = { mode: 'code', resendAt: Date.now() + minute, expiresAt: Date.now() + 30 * minute })],
      ['a page to return to', 4 * hour, (context) => void Object.assign(context, { authReturn: '/orders', authReturnExpiresAt: Date.now() + 30 * minute })],
      ['a page to return to, without an end', 31 * day, (context) => void (context.authReturn = '/orders')],
      ['a backend cookie of ten days', 10 * day, (context) => void (context.cookies['__Host-tasselli.external.device'] = cookie(10 * day))],
      ['a backend cookie past the time of the store', 31 * day, (context) => void (context.cookies['__Host-tasselli.external.device'] = cookie(90 * day))],
      ['a backend cookie without an end', 31 * day, (context) => void (context.cookies['__Host-tasselli.external.device'] = cookie())],
      ['receipts, the last to lapse', 9 * hour, (context) => void (context.receipts = [9, 1].map((hours) => ({ id: `r${hours}`, expiresAt: Date.now() + hours * hour })))],
      ['a proof', 5 * hour, (context) => void (context.stepUp = { token: 't', expiresAt: Date.now() + 5 * hour })],
      ['an enrollment', 6 * hour, (context) => void (context.enrollment = { kind: 'totp', expiresAt: Date.now() + 6 * hour })],
      ['product state', 31 * day, (context) => void context.product.items.push('lamp')],
      ['product state withheld', 31 * day, (context) => void (context.heldProduct = { items: ['lamp'], theme: null })],
      ['product state as a new browser has it', 4 * hour, (context) => void Object.assign(context, { subject: 'someone', product: { theme: null, items: [] } })],
      ['a field the layer does not know', 31 * day, (context) => void Object.assign(context, { ownField: 'v' })],
    ];
    for (const [what, expected, change] of cases) {
      const visitor = browser();
      await visitor.change(change);
      await keptFor(shelf, expected, what);
      await shelf.store.remove(await recordName(visitor.id()));
    }
  });

  test('a session keeps the time of the store; a sign-out or an expiry shortens it, unless product state stays', async () => {
    const answers: Record<string, Answer> = {
      '/auth/identity/login/browser/password': grant,
      '/auth/session/browser/logout': () => new Response(null, { status: 204 }),
      '/auth/session/browser/refresh': () => tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 }),
    };
    const { browser } = serve(shelf.store, answers);
    const person = browser();
    await person.login();
    await keptFor(shelf, 31 * day, 'signed in');
    await person.change((context) => void (context.product.theme = 'dark'));
    vi.advanceTimersByTime(4 * hour + minute);
    await shelf.sweep(1);
    assert.strictEqual((await person.post('/session/sign-out')).status, 200);
    await keptFor(shelf, 4 * hour, 'signed out, with nothing kept');

    await person.login();
    await person.change((context) => void context.product.items.push('lamp'));
    await person.post('/session/sign-out');
    await keptFor(shelf, 31 * day, 'signed out, with the items the product keeps');

    await person.login();
    await keptFor(shelf, 31 * day, 'signed in again');
    const before = person.id();
    answers['/auth/identity/state'] = () => tasselliSessionErrorResponse('Authentication.InvalidSession', { status: 401 });
    assert.strictEqual((await person.state()).status, 'anonymous');
    assert.strictEqual(person.id(), before);
    await keptFor(shelf, 4 * hour, 'an expired session, in the same record');
    vi.advanceTimersByTime(4 * hour + minute);
    await shelf.sweep(0);
  });

  test('a pending second factor is answered from the record, and its sign-in gets the time of the store', async () => {
    const { browser } = serve(shelf.store, {
      '/auth/identity/login/browser/password': () => tasselliSuccessResponse(tasselliLoginSecondFactor({ expiresAt: new Date(Date.now() + 5 * minute).toISOString() })),
      '/auth/identity/login/browser/second-factor/totp': grant,
    });
    const person = browser();
    assert.strictEqual((await person.login()).body.state.status, 'second-factor-required');
    await keptFor(shelf, 4 * hour, 'waiting for the code');
    vi.advanceTimersByTime(4 * minute);
    await shelf.sweep(1);
    assert.strictEqual((await person.post('/login/second-factor/totp', { code: '123456' })).body.state.status, 'authenticated');
    await keptFor(shelf, 31 * day, 'signed in');
  });

  test('records stored without a time of their own are read as before: the session goes on, the visitor too', async () => {
    const { browser, calls } = serve(shelf.store, { '/auth/identity/login/browser/password': refused });
    const cookie = (value: string, left: number) => ({ value, path: '/', expiresAt: Date.now() + left });
    const record = (cookies: KitContext['cookies']) => JSON.stringify({ schema: 1, expiresAt: Date.now() + 20 * day, cookies, product: { items: [], theme: null } });
    const signedIn = 'a'.repeat(43);
    await shelf.store.write(await recordName(signedIn), await seal(stateKey, signedIn, record({ [`${prefix}access`]: cookie('a1', 5 * day), [`${prefix}refresh`]: cookie('r1', 9 * day), [`${prefix}client`]: cookie('b1', 9 * day) })), null);
    await keptFor(shelf, 31 * day, 'a record without a time of its own');
    vi.advanceTimersByTime(4 * day);
    await shelf.sweep(1);
    const person = browser();
    person.adopt(signedIn);
    assert.strictEqual((await person.state()).status, 'authenticated');
    assert.include(calls(), '/auth/identity/state');
    await keptFor(shelf, 31 * day, 'its session was read and stored again');
    await shelf.store.remove(await recordName(signedIn));

    const anonymous = 'b'.repeat(43);
    await shelf.store.write(await recordName(anonymous), await seal(stateKey, anonymous, record({ [`${prefix}client`]: cookie('b2', 9 * day) })), null);
    const visitor = browser();
    visitor.adopt(anonymous);
    assert.strictEqual((await visitor.login()).status, 401);
    await keptFor(shelf, 4 * hour, 'its next write gives it one');
  });

  test.each([
    ['a refusal', { '/auth/identity/login/browser/password': refused }, 401],
    ['a limit', { '/auth/identity/login/browser/password': () => tasselliErrorResponse('Authentication.RateLimited', { status: 429 }) }, 429],
    ['no answer to the login', { '/auth/identity/login/browser/password': () => { throw new Error('no answer'); } }, 503],
    ['no answer at all', { '/auth/session/browser/context': () => { throw new Error('no answer'); } }, 503],
  ] as [string, Record<string, Answer>, number][])('the records of many browsers that did not sign in are gone after 4 hours: %s', async (_what, answers, status) => {
    const { browser } = serve(shelf.store, answers);
    for (let index = 0; index < 20; index++) assert.strictEqual((await browser().login()).status, status);
    const due = await shelf.due();
    assert.lengthOf(due, 20);
    for (const left of due) assert.closeTo(left, 4 * hour, minute / 2);
    vi.advanceTimersByTime(4 * hour + minute);
    await shelf.sweep(0);
  });

  test('a namespace and a store that passes the calls on keep the time', async () => {
    const seen: string[] = [];
    const inner = namespacedStore(shelf.store, 'shop');
    const watched: ContextStore = { ...inner, write: (id, sealed, version) => (seen.push('write'), inner.write(id, sealed, version)) };
    const { browser } = serve(watched, { '/auth/identity/login/browser/password': refused });
    await browser().login();
    assert.include(seen, 'write');
    await keptFor(shelf, 4 * hour, 'through two stores');
  });
});

test('a store of the product gets the same calls as before, for a visitor and for a session', async () => {
  const memory = memoryContextStore();
  const calls: unknown[][] = [];
  const store: ContextStore = {
    read: memory.read,
    remove: memory.remove,
    write: async (...args: unknown[]) => (calls.push(args), memory.write(...(args as Parameters<ContextStore['write']>))),
    rotate: async (...args: unknown[]) => (calls.push(args), memory.rotate(...(args as Parameters<ContextStore['rotate']>))),
  };
  let answer: Answer = refused;
  const { browser } = serve(store, { '/auth/identity/login/browser/password': () => answer() });
  const visitor = browser();
  assert.strictEqual((await visitor.login()).status, 401);
  answer = grant;
  assert.strictEqual((await visitor.login()).body.state.status, 'authenticated');
  assert.deepEqual([...new Set(calls.map((args) => args.length))].sort(), [3, 4], 'three values for a write, four for a rotation');
  assert.lengthOf([...memory.records], 1);
});

test('a layer without the session functions, and the cookies of a strategy of its own, keep a record as before', async () => {
  const shelf = await objects();
  const layer = createContextLayer({ config, store: shelf.store });
  await layer.withContext(requestEvent({ method: 'POST' }), async (context) => void (context.cookies.other = { value: 'v', expiresAt: Date.now() + minute }));
  await keptFor(shelf, 31 * day, 'a layer that cannot tell a session');

  const other = await objects();
  // The Tasselli strategy without the names it tells the Kit alone, as a product's strategy is.
  const own = Object.fromEntries(Object.entries(sealedContext())) as unknown as SessionStrategy;
  const { browser } = serve(other.store, { '/auth/identity/login/browser/password': refused }, { session: own });
  await browser().login();
  await keptFor(other, 30 * day, 'its binding cookie counts until it expires');
});

test('a product state that differs for every new browser counts as state', async () => {
  const shelf = await objects();
  const { browser } = serve(shelf.store, { '/auth/identity/login/browser/password': refused }, { product: { initial: () => ({ items: [crypto.randomUUID()], theme: null }), validate: basket.validate } });
  await browser().login();
  await keptFor(shelf, 31 * day, 'a basket id made for the visitor');
});

test.each([Number.NaN, 0, -1, -Infinity, 'a day' as never])('the file store refuses a prune time that is no duration: %s', (pruneAfterMs) => {
  assert.throws(() => fileContextStore({ directory: join(tmpdir(), 'kit-lifetime-refused'), pruneAfterMs }), TypeError, 'pruneAfterMs');
});

test.each([[2 * hour, 2 * hour], [0.5 * minute + 0.5, 0.5 * minute], [500 * day, 4 * hour], [Infinity, undefined]])('the file store takes any other prune time: %s', async (pruneAfterMs, expected) => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-lifetime-'));
  const store = fileContextStore({ directory, pruneAfterMs });
  try {
    const { browser } = serve(store, { '/auth/identity/login/browser/password': refused });
    assert.strictEqual((await browser().login()).status, 401);
    const [name] = (await readdir(directory)).filter((entry) => entry.endsWith('.sealed'));
    const written = (await stat(join(directory, name!))).mtimeMs;
    if (expected !== undefined) assert.closeTo(written + pruneAfterMs - Date.now(), expected, minute / 2, 'never longer than the time of the store');
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
