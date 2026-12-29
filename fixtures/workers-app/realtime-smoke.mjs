// The realtime relay on the adapter-cloudflare build in workerd (Miniflare), with the flags of the generated
// wrangler.json: a sign-in through the BFF, then a WebSocket through the realtime handle and a service binding to a
// stand-in hub Worker (hub-worker.mjs). Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { subscribe } from 'node:diagnostics_channel';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Miniflare's client leaves the connection of a refused upgrade open without an error listener, and on Windows the end of
// workerd resets it. A request that fails still rejects.
subscribe('net.client.socket', ({ socket }) => socket.on('error', () => undefined));

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
assert.ok(wrangler.compatibility_flags.includes('no_web_socket_compression'), 'the relay Worker turns off browser-leg compression');
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));

const secret = 'fixture-secret-'.padEnd(40, 'x');
const worker = (bindings = {}) =>
  new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'app',
          modules,
          modulesRoot: workerDirectory,
          compatibilityDate: wrangler.compatibility_date,
          compatibilityFlags: wrangler.compatibility_flags,
          bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: secret, FIXTURE_BACKEND_BINDING: 'BACKEND', FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'), ...bindings },
          serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: 'hub' },
        },
        { name: 'hub', modules: true, scriptPath: join(import.meta.dirname, 'hub-worker.mjs'), compatibilityDate: wrangler.compatibility_date },
      ],
    }),
  );
const miniflare = worker();

const request = (path, init) => miniflare.dispatchFetch(`https://app.example${path}`, init);
const upgradeHeaders = (cookie, extra = {}) => ({
  upgrade: 'websocket',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-version': '13',
  'sec-websocket-extensions': 'permessage-deflate',
  origin: 'https://app.example',
  cookie,
  ...extra,
});

function listen(socket) {
  const seen = { messages: [], closed: undefined };
  socket.addEventListener('message', (event) => seen.messages.push(String(event.data)));
  socket.addEventListener('close', (event) => (seen.closed = [event.code, event.reason]));
  return seen;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, ms = 5_000) {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await sleep(20);
  return check();
}

try {
  const state = await request('/api/rt/state');
  assert.equal(state.status, 200, await state.clone().text());
  let cookie = state.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const csrf = (await state.json()).csrf;
  const login = await request('/api/rt/login/password', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': csrf, 'x-app-request-id': 'workers-realtime-login-01' },
    body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
  });
  const signedIn = await login.json();
  assert.equal(login.status, 200, JSON.stringify(signedIn));
  cookie = login.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];

  const prepared = await request('/api/realtime/prepare', { method: 'POST', headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': signedIn.state.csrf }, body: '{}' });
  assert.equal(prepared.status, 200);
  assert.equal(typeof (await prepared.json()).expiresAt, 'number');

  const refused = await request('/realtime/notices', { headers: upgradeHeaders(cookie, { origin: 'https://evil.example' }) });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, 'Bff.CsrfRejected');

  const opened = await request('/realtime/notices', { headers: upgradeHeaders(cookie) });
  assert.equal(opened.status, 101);
  assert.equal(opened.headers.get('server'), null, 'no backend header in the browser 101');
  assert.match(opened.headers.get('x-trace-id') ?? '', /^[0-9a-f]{32}$/);
  const socket = opened.webSocket;
  socket.accept();
  const seen = listen(socket);
  socket.send('{"protocol":"json","version":1}\u001e');
  socket.send('info');
  assert.ok(await until(() => seen.messages.length >= 2), JSON.stringify(seen));
  assert.equal(seen.messages[0], '{}\u001e');
  const info = JSON.parse(seen.messages[1]);
  assert.match(info.cookie, /__Host-tasselli-access=a1/);
  assert.equal(info.origin, 'https://app.example');
  assert.equal(info.secret, secret);
  assert.equal(info.extensions, null, 'no extension reaches the hub');
  assert.equal(info.authorization, null);
  socket.send('x'.repeat(70_000));
  assert.ok(await until(() => seen.closed !== undefined));
  assert.deepEqual(seen.closed, [1009, 'Bff.MessageTooBig']);

  // A sign-out in the same isolate closes the relay with 1008 and the BFF's reason.
  const again = await request('/realtime/notices', { headers: upgradeHeaders(cookie) });
  const second = again.webSocket;
  second.accept();
  const secondSeen = listen(second);
  const signOut = await request('/api/rt/session/sign-out', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': signedIn.state.csrf, 'x-app-request-id': 'workers-realtime-signout-1' },
    body: '{}',
  });
  assert.equal(signOut.status, 200, await signOut.clone().text());
  assert.ok(await until(() => secondSeen.closed !== undefined));
  assert.deepEqual(secondSeen.closed, [1008, 'Bff.SignedOut']);
  const afterSignOut = await request('/realtime/notices', { headers: upgradeHeaders(cookie) });
  assert.equal(afterSignOut.status, 401, 'the old context id carries no session');
} finally {
  await miniflare.dispose();
}

// The whole createHandle in front of the realtime handle (informational: the docs advise the realtime handle first).
const reversed = worker({ FIXTURE_REALTIME_ORDER: 'kit-first' });
try {
  const send = (path, init) => reversed.dispatchFetch(`https://app.example${path}`, init);
  const state = await send('/api/rt/state');
  let cookie = state.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const login = await send('/api/rt/login/password', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': (await state.json()).csrf, 'x-app-request-id': 'workers-realtime-reversed-1' },
    body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
  });
  assert.equal(login.status, 200);
  cookie = login.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const opened = await send('/realtime/notices', { headers: upgradeHeaders(cookie) });
  assert.equal(opened.status, 101, 'the 101 and its socket pass createHandle');
  const socket = opened.webSocket;
  socket.accept();
  const seen = listen(socket);
  socket.send('{"protocol":"json","version":1}\u001e');
  assert.ok(await until(() => seen.messages.length >= 1));
  assert.equal(seen.messages[0], '{}\u001e');
  const added = ['cache-control', 'x-frame-options', 'x-robots-tag', 'content-security-policy', 'set-cookie'].filter((name) => opened.headers.get(name) !== null);
  assert.ok(!added.includes('set-cookie'), 'no cookie on a 101');
  console.log(`workers fixture: a 101 behind createHandle relays; createHandle added ${added.join(', ') || 'no listed header'}`);
  socket.close(1000);
} finally {
  await reversed.dispose();
}
console.log('workers fixture: realtime checks passed in workerd');
