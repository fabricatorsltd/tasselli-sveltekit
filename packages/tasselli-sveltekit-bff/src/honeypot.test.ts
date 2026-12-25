import type { RequestEvent } from '@sveltejs/kit';
import { afterEach, assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createHoneypotHandle, defaultHoneypotPaths, honeypotSource, type HoneypotOptions } from './honeypot.ts';
import { requestEvent, type TestRequestEventInit } from './testing.ts';

const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendOrigin: 'https://api.example',
  bffSecret: 's'.padEnd(40, '01234'),
  traceSecret: 't'.padEnd(40, '01234'),
  locales: ['en', 'it'],
  baseLocale: 'en',
}));

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

function setup(options: Partial<HoneypotOptions> = {}, answer: (sent: Sent) => Response | Promise<Response> = () => new Response(null, { status: 404 })) {
  const sent: Sent[] = [];
  const handle = createHoneypotHandle({
    config,
    send: () => ({
      origin: 'https://backend.internal',
      fetch: (async (input: URL, init: RequestInit) => {
        const call = { url: String(input), method: init.method ?? 'GET', headers: new Headers(init.headers), body: init.body };
        sent.push(call);
        return answer(call);
      }) as typeof fetch,
    }),
    ...options,
  });
  const resolved: RequestEvent[] = [];
  const hit = async (path: string, init: TestRequestEventInit = {}) => {
    const event = requestEvent({ url: `https://app.example${path}`, cookies: { PARAGLIDE_LOCALE: 'it', session: 'x' }, headers: { 'user-agent': 'scanner', 'x-forwarded-for': '192.0.2.99', 'cf-connecting-ip': '192.0.2.98' }, ...init });
    const response = await handle({
      event,
      resolve: async (inner) => {
        resolved.push(inner);
        return new Response('not found', { status: 404 });
      },
    });
    return { event, response };
  };
  return { sent, hit, resolved };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

// A clock the limits read, moved by hand: these tests also run in workerd, where vitest's fake timers do not exist.
const realNow = Date.now;
let now: number | undefined;
const freeze = () => {
  now = realNow();
  Date.now = () => now!;
};
const advance = (ms: number) => void (now! += ms);

afterEach(() => {
  Date.now = realNow;
  now = undefined;
});

test('forwards a hit on a decoy path as a GET of the configured entry, with the BFF secret and the platform address', async () => {
  const { sent, hit } = setup();
  const { response } = await hit('/.env?debug=1', { clientAddress: '198.51.100.7', method: 'POST', body: 'a=1' });
  assert.strictEqual(response.status, 404);
  assert.strictEqual(await response.text(), 'not found', 'the app answers as for any unknown path');
  await settle();
  assert.lengthOf(sent, 1);
  assert.strictEqual(sent[0]!.url, 'https://backend.internal/.env', 'no query, the entry only');
  assert.strictEqual(sent[0]!.method, 'GET');
  assert.isUndefined(sent[0]!.body);
  const headers = sent[0]!.headers;
  assert.strictEqual(headers.get('x-bff-client-ip'), '198.51.100.7', 'the platform address, never a request header');
  assert.strictEqual(headers.get('x-bff-secret'), 's'.padEnd(40, '01234'));
  assert.deepEqual(
    [...headers.keys()].sort(),
    ['accept', 'origin', 'traceparent', 'x-bff-client-ip', 'x-bff-secret', 'x-tasselli-trace-secret'],
    'no cookie, user agent, forwarding header, language or zone',
  );
});

test('the visitor sees the trace id of any unknown path, whatever the host answers and whenever', async () => {
  const hostTrace = '0af7651916cd43dd8448eb211c80319c';
  const { sent, hit } = setup({}, () => new Response('{}', { status: 404, headers: { 'content-type': 'application/json', 'x-tasselli-traceid': hostTrace } }));
  const trace = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' };
  const locals = { trace, product: 'kept' };
  const { event } = await hit('/.env', { locals });
  await settle();
  assert.match(sent[0]!.headers.get('traceparent')!, new RegExp(`^00-${trace.traceId}-`), 'the forward continues the trace');
  assert.strictEqual(event.locals, locals);
  assert.deepEqual(locals, { trace: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' }, product: 'kept' });
  const bare = await hit('/.env', { locals: {} });
  await settle();
  assert.deepEqual(bare.event.locals, {});
});

test('matches exact paths without their trailing slash and prefixes case-insensitively, forwarding the configured entry', async () => {
  const { sent, hit } = setup({ paths: ['/.git/HEAD', '/wp-admin*', '/old/'] }, () => new Response(null, { status: 404 }));
  await hit('/.GIT/head/', { clientAddress: '198.51.100.1' });
  await hit('/WP-Admin/setup-config.php', { clientAddress: '198.51.100.2' });
  await hit('/old', { clientAddress: '198.51.100.3' });
  await hit('/%2egit/HEAD', { clientAddress: '198.51.100.4' });
  await hit('/.git', { clientAddress: '198.51.100.5' });
  await hit('/wp', { clientAddress: '198.51.100.6' });
  await settle();
  assert.deepEqual(
    sent.map((call) => call.url),
    ['https://backend.internal/.git/HEAD', 'https://backend.internal/wp-admin', 'https://backend.internal/old', 'https://backend.internal/.git/HEAD'],
  );
});

test('leaves other paths and sub-requests alone', async () => {
  const { sent, hit, resolved } = setup();
  await hit('/account');
  await hit('/.env', { clientAddress: '198.51.100.9' }).then(() => undefined);
  const sub = requestEvent({ url: 'https://app.example/.env' });
  (sub as { isSubRequest: boolean }).isSubRequest = true;
  await createHoneypotHandle({ config, send: () => ({ origin: 'https://backend.internal', fetch: (() => assert.fail('sent')) as typeof fetch }) })({ event: sub, resolve: async () => new Response(null, { status: 404 }) });
  await settle();
  assert.lengthOf(sent, 1);
  assert.lengthOf(resolved, 2);
});

test('answers with the configured answer without waiting for the backend', async () => {
  let release!: () => void;
  const waited: Promise<unknown>[] = [];
  const { sent, hit, resolved } = setup(
    { answer: (_, entry) => new Response(`decoy ${entry}`, { status: 418 }), waitUntil: (promise) => void waited.push(promise) },
    () => new Promise<Response>((done) => (release = () => done(new Response(null, { status: 404 })))),
  );
  const { response } = await hit('/wp-admin/x');
  assert.strictEqual(response.status, 418);
  assert.strictEqual(await response.text(), 'decoy /wp-admin*');
  assert.lengthOf(resolved, 0);
  assert.lengthOf(waited, 1, 'the forward is handed to waitUntil');
  await settle();
  assert.lengthOf(sent, 1);
  release();
  assert.isUndefined(await waited[0]);
});

test('swallows backend failures, refusals and timeouts', async () => {
  const outcomes: Array<() => Response | Promise<Response>> = [
    () => {
      throw new Error('binding down');
    },
    () => new Response('{"code":"X.Y"}', { status: 500, headers: { 'content-type': 'application/json' } }),
    () => new Response(null, { status: 302, headers: { location: 'https://elsewhere' } }),
    () => new Promise<Response>(() => undefined),
  ];
  let index = 0;
  const waited: Promise<unknown>[] = [];
  const { sent, hit } = setup({ timeoutMs: 20, waitUntil: (promise) => void waited.push(promise) }, () => outcomes[index++]!());
  for (let n = 0; n < outcomes.length; n++) {
    const { response } = await hit('/.env', { clientAddress: `198.51.100.${n + 1}` });
    assert.strictEqual(response.status, 404);
  }
  assert.deepEqual(await Promise.all(waited), [undefined, undefined, undefined, undefined]);
  assert.lengthOf(sent, 4);
});

test('forwards at most the per-source limit in a window, counting an IPv6 /64 as one source', async () => {
  freeze();
  const { sent, hit } = setup({ perSource: { limit: 3, windowMs: 600_000 } });
  for (let n = 0; n < 5; n++) await hit('/.env', { clientAddress: '198.51.100.7' });
  for (let n = 0; n < 5; n++) await hit('/.env', { clientAddress: `2001:db8:1:2::${n + 1}` });
  await settle();
  assert.lengthOf(sent, 6);
  advance(600_000);
  await hit('/.env', { clientAddress: '198.51.100.7' });
  await settle();
  assert.lengthOf(sent, 7, 'a new window allows the source again');
});

test('caps forwards per minute across sources and in flight', async () => {
  freeze();
  const perMinute = setup({ maxPerMinute: 2 });
  for (let n = 0; n < 5; n++) await perMinute.hit('/.env', { clientAddress: `198.51.100.${n + 1}` });
  await settle();
  assert.lengthOf(perMinute.sent, 2);
  advance(30_000);
  await perMinute.hit('/.env', { clientAddress: '198.51.100.50' });
  await settle();
  assert.lengthOf(perMinute.sent, 3, 'the allowance refills over the minute');

  const pending: Array<() => void> = [];
  const inFlight = setup({ maxInFlight: 2 }, () => new Promise<Response>((done) => pending.push(() => done(new Response(null, { status: 404 })))));
  for (let n = 0; n < 4; n++) await inFlight.hit('/.env', { clientAddress: `198.51.100.${n + 1}` });
  await settle();
  assert.lengthOf(inFlight.sent, 2);
  for (const release of pending.splice(0)) release();
  await settle();
  await settle();
  await inFlight.hit('/.env', { clientAddress: '198.51.100.60' });
  await settle();
  assert.lengthOf(inFlight.sent, 3, 'a finished forward frees its slot');
});

test('frees a slot whose forward never settles once it is past the timeout', async () => {
  freeze();
  const { sent, hit } = setup({ maxInFlight: 2, timeoutMs: 60_000 }, () => new Promise<Response>(() => undefined));
  for (let n = 0; n < 3; n++) await hit('/.env', { clientAddress: `198.51.100.${n + 1}` });
  await settle();
  assert.lengthOf(sent, 2);
  advance(61_001);
  await hit('/.env', { clientAddress: '198.51.100.9' });
  await settle();
  assert.lengthOf(sent, 3);
});

test('evicts the least recently used source beyond maxTrackedSources', async () => {
  const { sent, hit } = setup({ perSource: { limit: 1, windowMs: 600_000 }, maxTrackedSources: 2 });
  await hit('/.env', { clientAddress: '198.51.100.1' });
  await hit('/.env', { clientAddress: '198.51.100.2' });
  await hit('/.env', { clientAddress: '198.51.100.3' });
  await hit('/.env', { clientAddress: '198.51.100.1' });
  await hit('/.env', { clientAddress: '198.51.100.3' });
  await settle();
  assert.lengthOf(sent, 4);
});

test('a path of any length is matched in one pass, its trailing slashes left out', async () => {
  const { sent, hit } = setup({ paths: ['/old'], perSource: { limit: 100, windowMs: 600_000 } });
  const started = Date.now();
  for (const path of [`/${'/'.repeat(200_000)}a`, `/old${'/'.repeat(200_000)}a`, `/a${'%2F'.repeat(60_000)}b`]) {
    assert.strictEqual((await hit(path)).response.status, 404);
  }
  assert.isBelow(Date.now() - started, 2_000);
  assert.strictEqual(sent.length, 0);
  for (const path of ['/old', '/old/', '/old///', '/OLD%2F', `/old${'/'.repeat(200_000)}`]) await hit(path);
  for (const path of ['/', '//', '/old/a', '/older']) await hit(path);
  assert.strictEqual(sent.length, 5);
});

test('skips the forward when the platform has no client address', async () => {
  const { sent, hit } = setup();
  const event = {
    ...requestEvent({ url: 'https://app.example/.env' }),
    getClientAddress: () => {
      throw new Error('no address');
    },
  };
  const handle = createHoneypotHandle({ config, send: () => ({ origin: 'https://backend.internal', fetch: (() => assert.fail('sent')) as typeof fetch }) });
  const response = await handle({ event, resolve: async () => new Response(null, { status: 404 }) });
  assert.strictEqual(response.status, 404);
  await hit('/nothing');
  await hit('/.env', { clientAddress: '' });
  await settle();
  assert.lengthOf(sent, 0);
});

test('fails closed on an address the host would not take, and reports every skip', async () => {
  const skipped: string[] = [];
  const { sent, hit } = setup({ onSkip: (reason) => void skipped.push(reason), perSource: { limit: 1, windowMs: 600_000 } });
  for (const clientAddress of ['not-an-ip', 'fe80::1%eth0', '198.51.100.7, 192.0.2.1', '198.51.100.256', '01.2.3.4', ' 198.51.100.7', '[2001:db8::1]', 'a'.repeat(46), '2001:db8::1::2']) {
    const { response } = await hit('/.env', { clientAddress });
    assert.strictEqual(response.status, 404, clientAddress);
  }
  await settle();
  assert.lengthOf(sent, 0);
  assert.deepEqual(skipped, Array(9).fill('address'));
  await hit('/.env', { clientAddress: '2001:DB8::1' });
  await hit('/.env', { clientAddress: '::ffff:198.51.100.7' });
  await hit('/.env', { clientAddress: '198.51.100.7' });
  await settle();
  assert.deepEqual(sent.map((call) => call.headers.get('x-bff-client-ip')), ['2001:DB8::1', '::ffff:198.51.100.7'], 'a mapped IPv4 counts as the IPv4 source');
  assert.deepEqual(skipped.slice(9), ['limit']);
});

test('a throwing onSkip changes nothing', async () => {
  const { response } = await setup({ onSkip: () => {
    throw new Error('counter down');
  } }).hit('/.env', { clientAddress: 'nope' });
  assert.strictEqual(response.status, 404);
});

test('refuses invalid paths and limits at creation', () => {
  for (const path of ['.env', '/', '/*', '/a//b', '/a/../b', '/a/*/b', '/a b', '/a%2fb', '/a?b']) {
    assert.throws(() => createHoneypotHandle({ config, paths: [path] }), TypeError, undefined, path);
  }
  for (const limits of [{ maxInFlight: 0 }, { maxPerMinute: 1.5 }, { perSource: { limit: 0, windowMs: 1 } }, { timeoutMs: -1 }]) {
    assert.throws(() => createHoneypotHandle({ config, ...limits }), TypeError);
  }
  assert.doesNotThrow(() => createHoneypotHandle({ config }));
  assert.include(defaultHoneypotPaths, '/wp-admin*');
});

test('partitions sources as the host does', () => {
  assert.strictEqual(honeypotSource('198.51.100.7'), '198.51.100.7');
  assert.strictEqual(honeypotSource('::ffff:198.51.100.7'), '198.51.100.7');
  assert.strictEqual(honeypotSource('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
  assert.strictEqual(honeypotSource('2001:0db8:0001:0002::9'), '2001:db8:1:2::/64');
  assert.strictEqual(honeypotSource('2001:db8::1'), '2001:db8:0:0::/64');
  assert.strictEqual(honeypotSource('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.strictEqual(honeypotSource('not an address'), 'not an address');
});
