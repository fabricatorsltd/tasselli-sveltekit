import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createUnsubscribeWorker } from './unsubscribe-worker.ts';

const token = `u1.${'A'.repeat(35)}.${'b'.repeat(43)}`;
const config = defineBffConfig(() => ({
  publicOrigin: 'https://app.example',
  backendBinding: 'BACKEND',
  backendOrigin: 'https://api.internal',
  bffSecret: 's'.padEnd(40, '01234'),
  locales: ['en'],
  baseLocale: 'en',
}));

type Seen = { method: string; url: string; headers: Record<string, string>; body: string };

function backend(answer: (request: Request) => Response = () => new Response(null, { status: 200 })) {
  const seen: Seen[] = [];
  const env = {
    BACKEND: {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const request = new Request(input, init);
        seen.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
        return answer(request);
      },
    },
  };
  return { env, seen };
}

const form = (body = 'List-Unsubscribe=One-Click', headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '198.51.100.7', cookie: '__Host-app-context=abc', authorization: 'Bearer x', 'x-forwarded-for': '10.0.0.1', ...headers },
  body,
});

async function seen(response: Response) {
  return { status: response.status, body: await response.text(), cache: response.headers.get('cache-control'), retryAfter: response.headers.get('retry-after'), location: response.headers.get('location') };
}

test('a one-click POST without Origin is forwarded with the secret and the client address, never a cookie or another header', async () => {
  const { env, seen: requests } = backend();
  const worker = createUnsubscribeWorker({ config });
  const answer = await seen(await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, form()), env));
  assert.deepEqual([answer.status, answer.body, answer.cache], [200, '', 'no-store']);
  assert.strictEqual(requests.length, 1);
  const request = requests[0]!;
  assert.strictEqual(request.method, 'POST');
  assert.strictEqual(request.url, `https://api.internal/notifications/unsubscribe/${token}`);
  assert.strictEqual(request.body, 'List-Unsubscribe=One-Click');
  const allowed = ['content-length', 'content-type', 'x-bff-client-ip', 'x-bff-secret'];
  assert.deepEqual(Object.keys(request.headers).filter((name) => !allowed.includes(name)), [], 'only the forwarder headers');
  assert.strictEqual(request.headers['x-bff-secret'], 's'.padEnd(40, '01234'));
  assert.strictEqual(request.headers['x-bff-client-ip'], '198.51.100.7');
  assert.strictEqual(request.headers['content-type'], 'application/x-www-form-urlencoded');
});

test('a client address with a port is sent as the address, and a list is not sent: the request still reaches the backend', async () => {
  const original = console.warn;
  const logged: string[] = [];
  console.warn = (message: string) => void logged.push(message);
  try {
    const { env, seen: requests } = backend();
    const worker = createUnsubscribeWorker({ config });
    for (const address of ['198.51.100.7:50123', '198.51.100.7,192.0.2.1']) {
      const answer = await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, form(undefined, { 'cf-connecting-ip': address })), env);
      assert.strictEqual(answer.status, 200);
    }
    assert.deepEqual(requests.map((request) => request.headers['x-bff-client-ip']), ['198.51.100.7', undefined]);
    assert.strictEqual(logged.length, 1);
    assert.match(logged[0]!, /^\[unsubscribe\] the client address is not one IP address/);
    assert.notInclude(logged[0]!, '198.51.100.7');
  } finally {
    console.warn = original;
  }
});

test('a multipart body passes with its boundary; other types, large bodies, bad tokens and queries get the same 200 and reach nothing', async () => {
  const { env, seen: requests } = backend();
  const worker = createUnsubscribeWorker({ config });
  const multipart = '--b\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--b--\r\n';
  assert.strictEqual((await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, form(multipart, { 'content-type': 'multipart/form-data; boundary=b' })), env)).status, 200);
  assert.strictEqual(requests[0]!.headers['content-type'], 'multipart/form-data; boundary=b');
  const refused: Array<[string, RequestInit]> = [
    [`/notifications/unsubscribe/${token}`, form('{}', { 'content-type': 'application/json' })],
    [`/notifications/unsubscribe/${token}`, form('List-Unsubscribe=One-Click', { 'content-type': 'text/plain' })],
    [`/notifications/unsubscribe/${token}`, form(`a=${'x'.repeat(8 * 1024)}`)],
    [`/notifications/unsubscribe/${token}?x=1`, form()],
    [`/notifications/unsubscribe/${token}/more`, form()],
    [`/notifications/unsubscribe/u1.short.sig`, form()],
    [`/notifications/unsubscribe/`, form()],
    [`/notifications/unsubscribe/${token}`, form('List-Unsubscribe=One-Click', { 'cf-connecting-ip': '' })],
  ];
  for (const [path, init] of refused) {
    const answer = await seen(await worker.fetch(new Request(`https://app.example${path}`, init), env));
    assert.deepEqual([answer.status, answer.body], [200, ''], path);
  }
  assert.strictEqual(requests.length, 1);
});

test('the backend 429 passes with a valid Retry-After; any other backend answer or failure is the same 200', async () => {
  const answers: Array<() => Response> = [
    () => new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
    () => new Response(null, { status: 429, headers: { 'retry-after': 'soon' } }),
    () => new Response('{"code":"x"}', { status: 400 }),
    () => new Response(null, { status: 500 }),
    () => {
      throw new TypeError('network');
    },
  ];
  const { env } = backend(() => answers.shift()!());
  const worker = createUnsubscribeWorker({ config });
  const results = [];
  for (let index = 0; index < 5; index++) results.push(await seen(await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, form()), env)));
  assert.deepEqual(results.map((answer) => [answer.status, answer.retryAfter, answer.body]), [
    [429, '30', ''],
    [429, '60', ''],
    [200, null, ''],
    [200, null, ''],
    [200, null, ''],
  ]);
});

test('a GET changes nothing: the 303 to the preferences page passes unless it names the backend', async () => {
  const locations = ['https://app.example/settings/notifications', '/settings/notifications', 'https://api.internal/x', 'https://u@app.example/x', 'http://app.example/x', '//evil.example/x', null];
  const { env, seen: requests } = backend(() => {
    const location = locations.shift();
    return new Response(null, { status: location === null ? 404 : 303, headers: location ? { location } : {} });
  });
  const worker = createUnsubscribeWorker({ config, upstream: '/n/u/' });
  const results = [];
  for (let index = 0; index < 7; index++) results.push(await seen(await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, { headers: { 'cf-connecting-ip': '198.51.100.7' } }), env)));
  assert.deepEqual(results.map((answer) => [answer.status, answer.location]), [
    [303, 'https://app.example/settings/notifications'],
    [303, '/settings/notifications'],
    [404, null],
    [404, null],
    [404, null],
    [404, null],
    [404, null],
  ]);
  assert.ok(requests.every((request) => request.method === 'GET' && request.url === `https://api.internal/n/u/${token}` && request.body === ''));
  assert.strictEqual((await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, { method: 'PUT', body: 'x' }), env)).status, 404);
  assert.strictEqual((await worker.fetch(new Request('https://app.example/other'), env)).status, 404);
  assert.strictEqual(requests.length, 7);
});

test('a body the client abandons midway answers the uniform 200 and reaches nothing', async () => {
  const { env, seen: requests } = backend();
  const worker = createUnsubscribeWorker({ config });
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('List-Unsub'));
    },
    pull(controller) {
      controller.error(new TypeError('the client went away'));
    },
  });
  const init = { ...form(), body, duplex: 'half' } as RequestInit;
  const answer = await seen(await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, init), env));
  assert.deepEqual([answer.status, answer.body], [200, '']);
  assert.strictEqual(requests.length, 0);
});

test('a missing binding or an invalid configuration reaches nothing and answers as a refusal', async () => {
  const worker = createUnsubscribeWorker({ config });
  const broken = createUnsubscribeWorker({ config: defineBffConfig(() => ({ publicOrigin: 'nope' })) });
  const answers: Array<[Response, number]> = [
    [await worker.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, form()), {}), 200],
    [await broken.fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, { headers: { 'cf-connecting-ip': '1.2.3.4' } }), {}), 404],
    [await worker.fetch(new Request('https://app.example/other'), {}), 404],
  ];
  for (const [response, status] of answers) {
    // Every answer the Worker gives carries the token-path headers, refusals and failures included.
    assert.deepEqual(
      [response.status, response.headers.get('cache-control'), response.headers.get('referrer-policy'), response.headers.get('x-robots-tag')],
      [status, 'no-store', 'no-referrer', 'noindex'],
    );
  }
});

test('createUnsubscribeWorker checks its options', () => {
  assert.throws(() => createUnsubscribeWorker({} as never), TypeError);
  for (const prefix of ['/notifications/unsubscribe', 'notifications/', '/', '/a/../b/', '/a%2fb/']) {
    assert.throws(() => createUnsubscribeWorker({ config, prefix }), TypeError, /prefix/, prefix);
  }
  assert.throws(() => createUnsubscribeWorker({ config, headers: { bffSecret: 'bad name' } }), TypeError);
  assert.doesNotThrow(() => createUnsubscribeWorker({ config, prefix: '/u/', upstream: '/notifications/unsubscribe/' }));
});

test('with forwardPublicOrigin the forwarder names the configured public address, never what the client sent', async () => {
  const { env, seen: requests } = backend();
  const forwarding = defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendBinding: 'BACKEND', forwardPublicOrigin: true, bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' }));
  const init = form(undefined, { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' });
  for (const used of [forwarding, config]) await createUnsubscribeWorker({ config: used }).fetch(new Request(`https://app.example/notifications/unsubscribe/${token}`, init), env);
  assert.deepEqual(requests.map(({ headers }) => [headers['x-forwarded-proto'], headers['x-forwarded-host'], headers['x-forwarded-for']]), [['https', 'app.example', undefined], [undefined, undefined, undefined]]);
});
