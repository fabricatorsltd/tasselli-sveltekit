// The notification stream on the adapter-cloudflare build in workerd (Miniflare): a sign-in through the BFF, then the
// event stream, whose upstream hub socket is an Upgrade fetch through the service binding to the stand-in hub Worker
// (hub-worker.mjs). Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));

const miniflare = new Miniflare(
  convertV4MiniflareOptions({
    // Requests over HTTP (the drop cycles) reach the app under its public origin.
    upstream: 'https://app.example',
    workers: [
      {
        name: 'app',
        modules,
        modulesRoot: workerDirectory,
        compatibilityDate: wrangler.compatibility_date,
        compatibilityFlags: wrangler.compatibility_flags,
        bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'), FIXTURE_BACKEND_BINDING: 'BACKEND', FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234') },
        serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: 'hub' },
      },
      { name: 'hub', modules: true, scriptPath: join(import.meta.dirname, 'hub-worker.mjs'), compatibilityDate: wrangler.compatibility_date },
    ],
  }),
);
const request = (path, init) => miniflare.dispatchFetch(`https://app.example${path}`, init);

// Reads the body until `done` holds or it ends; `ended` says which.
async function read(response, done = () => false, ms = 5_000) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let ended = false;
  const deadline = Date.now() + ms;
  while (!done(text) && Date.now() < deadline) {
    const next = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve('wait'), deadline - Date.now()))]);
    if (next === 'wait') break;
    if (next.done) {
      ended = true;
      break;
    }
    text += decoder.decode(next.value, { stream: true });
  }
  return { text, ended, reader };
}

try {
  const state = await request('/api/rt/state');
  let cookie = state.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const login = await request('/api/rt/login/password', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': (await state.json()).csrf, 'x-app-request-id': 'workers-stream-login-0001' },
    body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
  });
  const signedIn = await login.json();
  assert.equal(login.status, 200, JSON.stringify(signedIn));
  cookie = login.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];

  const crossSite = await request('/api/rt/notifications/stream', { headers: { cookie, origin: 'https://evil.example' } });
  assert.equal(crossSite.status, 403);
  assert.equal((await crossSite.json()).code, 'Bff.CsrfRejected');

  // The first hub connection pushes two notices and then closes: the body carries both and ends with no denied.
  const first = await request('/api/rt/notifications/stream', { headers: { cookie, origin: 'https://app.example' } });
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type'), /^text\/event-stream/);
  const firstBody = await read(first);
  assert.ok(firstBody.ended, firstBody.text);
  assert.match(firstBody.text, /^retry: \d+\n\nevent: inbox\ndata: \{\}\n\nevent: inbox\ndata: \{\}\n\n$/);

  // A sign-out in the same isolate ends the next stream as denied, from the stream's own request.
  const second = await request('/api/rt/notifications/stream', { headers: { cookie } });
  const opened = await read(second, (text) => text.includes('event: inbox'));
  assert.ok(!opened.ended, opened.text);
  const signOut = await request('/api/rt/session/sign-out', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': signedIn.state.csrf, 'x-app-request-id': 'workers-stream-signout-1' },
    body: '{}',
  });
  assert.equal(signOut.status, 200, await signOut.clone().text());
  const decoder = new TextDecoder();
  let rest = '';
  for (;;) {
    const next = await opened.reader.read();
    if (next.done) break;
    rest += decoder.decode(next.value, { stream: true });
  }
  assert.ok(rest.endsWith('event: denied\ndata: {}\n\n'), rest);

  const after = await request('/api/rt/notifications/stream', { headers: { cookie } });
  assert.equal(await after.text(), 'event: denied\ndata: {}\n\n', 'the old context id carries no session');

  // A browser of its own for the drop cycles: they leave its places taken.
  const fresh = await request('/api/rt/state');
  cookie = fresh.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  const again = await request('/api/rt/login/password', {
    method: 'POST',
    headers: { cookie, origin: 'https://app.example', 'content-type': 'application/json', 'x-app-csrf': (await fresh.json()).csrf, 'x-app-request-id': 'workers-stream-login-0002' },
    body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
  });
  assert.equal(again.status, 200);
  cookie = again.headers.getSetCookie().find((line) => line.startsWith('__Host-app-context=')).split(';')[0];
  // Seven streams of one browser opened and dropped in turn are all admitted (the cap is six per context). Local workerd
  // never tells the stream that the client left, so the six places stay taken: the seventh is admitted because the
  // browser's oldest stream gives way, which this checks. Releasing a place on a disconnect is not shown here.
  // Over a real HTTP connection, which the client closes as a browser does.
  const base = await miniflare.ready;
  for (let cycle = 1; cycle <= 7; cycle++) {
    const leaving = new AbortController();
    const opened = await fetch(new URL('/api/rt/notifications/stream', base), { headers: { cookie }, signal: leaving.signal });
    const body = await read(opened, (text) => text.includes('event: inbox'));
    assert.ok(body.text.includes('event: inbox') && !body.ended, `cycle ${cycle}: ${body.text}`);
    leaving.abort();
    await body.reader.cancel().catch(() => undefined);
  }
  // The eighth within the minute: the places stay taken and no second stream gives way.
  const eighth = await read(await request('/api/rt/notifications/stream', { headers: { cookie } }));
  assert.ok(eighth.ended && /^retry: \d+\n\n$/.test(eighth.text), eighth.text);
} finally {
  await miniflare.dispose();
}
console.log('workers fixture: notification stream checks passed in workerd');
