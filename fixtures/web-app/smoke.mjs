// The static application as a browser and a mailbox provider use it: on the Node server, over a connection of its own, and on
// the Worker. The answers of the BFF next to those of SvelteKit are in parity-node.mjs and parity-workers.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '@tasselli/presentation/client';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const origin = 'https://app.example';
const page = await readFile(join(import.meta.dirname, 'public', 'index.html'), 'utf8');

/** A fetch of the page: its origin on every write, and the cookies of a browser, `__Host-` and `Secure` ones over HTTPS. */
function browser(send) {
  const jar = new Map();
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    const method = init.method ?? 'GET';
    if (jar.size) headers.set('cookie', [...jar].map(([name, value]) => `${name}=${value}`).join('; '));
    if (method !== 'GET') headers.set('origin', origin);
    const response = await send(String(input), { ...init, method, headers });
    for (const line of response.headers.getSetCookie()) {
      assert.match(line, /^__Host-[^;]*;.*Path=\/; HttpOnly; Secure; SameSite=Lax$/);
      const [name, value] = line.split(';')[0].split('=');
      jar.set(name, value);
    }
    return response;
  };
}

/** The checks both hosts pass. */
async function checked(host, send) {
  for (const path of ['/', '/index.html']) assert.equal(await (await send(path)).text(), page, path);
  assert.match((await send('/client.js')).headers.get('content-type'), /javascript/);
  assert.equal((await send('/nothing')).status, 404);
  assert.equal((await (await send('/api/nothing')).json()).code, 'Bff.RouteRejected');
  assert.equal((await send('/', { method: 'POST' })).status, 403, 'a form of another site never reaches the files');
  console.log(`web fixture: files and API of one origin on ${host}`);
}

const directory = await mkdtemp(join(tmpdir(), 'fixture-web-app-'));
const env = {
  FIXTURE_PUBLIC_ORIGIN: origin,
  FIXTURE_BACKEND_ORIGIN: 'https://api.example',
  FIXTURE_BFF_SECRET: 'fixture-secret-'.padEnd(40, 'x'),
  FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234'),
};
const server = spawn(process.execPath, ['dist/server.js'], { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env, FIXTURE_STATE_DIRECTORY: join(directory, 'contexts'), FIXTURE_SINGLE_NODE: 'true', FIXTURE_PROVIDERS: 'apple,google' } });
try {
  const [line] = await once(server.stdout, 'data');
  const base = /http:\/\/\S+/.exec(String(line))[0];
  // Through node:http: fetch cannot set the Host header.
  const send = (path, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = httpRequest(new URL(path, base), { method, headers: { ...Object.fromEntries(new Headers(headers)), host: 'app.example' } }, (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
          const answered = new Headers();
          for (let index = 0; index < response.rawHeaders.length; index += 2) answered.append(response.rawHeaders[index], response.rawHeaders[index + 1]);
          resolve(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: response.statusCode, headers: answered }));
        });
      });
      request.on('error', reject);
      request.end(body);
    });
  await checked('Node', send);

  const client = createClient({ fetch: browser(send) });
  assert.equal((await client.state()).status, 'anonymous');
  await client.operation('/login/password', { login: 'ada@example.com', password: 'correct horse' });
  assert.equal((await client.state()).status, 'authenticated');
  await client.operation('/session/sign-out', {});
  assert.equal((await client.state()).status, 'anonymous');
  console.log('web fixture: the client signs in and out through the web handler');

  const unsubscribe = await send('/notifications/unsubscribe/not-a-token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
  assert.deepEqual([unsubscribe.status, await unsubscribe.text(), unsubscribe.headers.get('referrer-policy')], [200, '', 'no-referrer']);
  console.log('web fixture: a one-click unsubscribe without an origin gets its uniform answer');
} finally {
  server.kill();
  if (server.exitCode === null) await once(server, 'exit');
  await rm(directory, { recursive: true, force: true });
}

const worker = join(import.meta.dirname, 'dist', 'worker');
const wrangler = JSON.parse(await readFile(join(worker, 'wrangler.json'), 'utf8'));
assert.ok(wrangler.compatibility_flags.includes('no_nodejs_compat'), 'Node.js compatibility must stay off');
const files = { '/': ['text/html', page], '/index.html': ['text/html', page], '/client.js': ['text/javascript', ''] };
const miniflare = new Miniflare(
  convertV4MiniflareOptions({
    modules: [{ type: 'ESModule', path: join(worker, wrangler.main) }],
    modulesRoot: worker,
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    bindings: { ...wrangler.vars, FIXTURE_BFF_SECRET: env.FIXTURE_BFF_SECRET, FIXTURE_STATE_KEY: env.FIXTURE_STATE_KEY },
    // Stands in for the assets of the deployment.
    serviceBindings: {
      ASSETS: (request) => {
        const [type, body] = files[new URL(request.url).pathname] ?? [];
        return type ? new Response(body, { headers: { 'content-type': type } }) : new Response(null, { status: 404 });
      },
    },
  }),
);
try {
  await checked('Workers', (path, init) => miniflare.dispatchFetch(`${origin}${path}`, init));
} finally {
  await miniflare.dispose();
}
