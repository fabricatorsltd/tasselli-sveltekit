// The one-click unsubscribe Worker, bundled as a product deploys it and run in workerd (Miniflare) with the app's
// flags: a mailbox provider's form POST without Origin reaches a stand-in backend Worker through the service binding
// with the BFF secret and the client address and no cookie, while the same POST to the SvelteKit Worker is refused by
// SvelteKit's own check. Local only; nothing is deployed.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';

const out = join(import.meta.dirname, '.svelte-kit', 'unsubscribe-worker');
await build({
  configFile: false,
  root: import.meta.dirname,
  logLevel: 'warn',
  ssr: { target: 'webworker', noExternal: true, resolve: { conditions: ['workerd', 'worker', 'import', 'default'], externalConditions: ['workerd', 'worker'] } },
  build: { ssr: join(import.meta.dirname, 'unsubscribe-worker.js'), outDir: out, emptyOutDir: true, target: 'es2022', minify: false, rolldownOptions: { output: { entryFileNames: 'index.js' } } },
});

const workerDirectory = join(import.meta.dirname, '.svelte-kit', 'cloudflare', 'worker');
const wrangler = JSON.parse(await readFile(join(workerDirectory, 'wrangler.json'), 'utf8'));
const files = (await readdir(workerDirectory, { recursive: true })).filter((file) => file.endsWith('.js')).sort();
const modules = [wrangler.main, ...files.filter((file) => file !== wrangler.main)].map((file) => ({ type: 'ESModule', path: join(workerDirectory, file) }));
const secret = 'fixture-secret-'.padEnd(40, 'x');
const bindings = { ...wrangler.vars, FIXTURE_BFF_SECRET: secret, FIXTURE_BACKEND_BINDING: 'BACKEND' };
const seen = [];

const miniflare = new Miniflare(
  convertV4MiniflareOptions({
    workers: [
      {
        name: 'unsubscribe',
        modules: [{ type: 'ESModule', path: join(out, 'index.js') }],
        compatibilityDate: wrangler.compatibility_date,
        compatibilityFlags: wrangler.compatibility_flags,
        bindings,
        serviceBindings: {
          BACKEND: async (request) => {
            seen.push({ method: request.method, url: request.url, headers: Object.fromEntries(request.headers), body: await request.text() });
            return new Response(null, { status: 200, headers: { server: 'Kestrel', 'set-cookie': 'backend=1' } });
          },
        },
      },
      {
        name: 'app',
        modules,
        modulesRoot: workerDirectory,
        compatibilityDate: wrangler.compatibility_date,
        compatibilityFlags: wrangler.compatibility_flags,
        bindings: { ...bindings, FIXTURE_STATE_KEY: 'k'.padEnd(43, '01234') },
        serviceBindings: { ASSETS: () => new Response('Not found', { status: 404 }), BACKEND: () => new Response(null, { status: 500 }) },
      },
    ],
  }),
);

const token = `u1.${'A'.repeat(35)}.${'b'.repeat(43)}`;
const form = (extra = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', cookie: '__Host-app-context=abc', 'cf-connecting-ip': '198.51.100.7', ...extra },
  body: 'List-Unsubscribe=One-Click',
});

try {
  const app = await miniflare.getWorker('app');
  const refused = await app.fetch(`https://app.example/notifications/unsubscribe/${token}`, form());
  assert.equal(refused.status, 403, 'SvelteKit refuses the provider form POST on the app Worker');
  assert.match(await refused.text(), /Cross-site POST form submissions are forbidden/);

  const worker = await miniflare.getWorker('unsubscribe');
  const answer = await worker.fetch(`https://app.example/notifications/unsubscribe/${token}`, form());
  assert.deepEqual([answer.status, await answer.text()], [200, '']);
  assert.equal(answer.headers.get('set-cookie'), null);
  assert.equal(answer.headers.get('server'), null);
  assert.equal(seen.length, 1);
  const forwarded = seen[0];
  assert.deepEqual([forwarded.method, new URL(forwarded.url).pathname, forwarded.body], ['POST', `/notifications/unsubscribe/${token}`, 'List-Unsubscribe=One-Click']);
  assert.equal(forwarded.headers['x-bff-secret'], secret);
  assert.equal(forwarded.headers['x-bff-client-ip'], '198.51.100.7');
  assert.equal(forwarded.headers['content-type'], 'application/x-www-form-urlencoded');
  for (const name of ['cookie', 'origin', 'cf-connecting-ip']) assert.equal(forwarded.headers[name], undefined, name);
  console.log('unsubscribe smoke: the unsubscribe Worker forwards a form POST without Origin; the app Worker refuses it');
} finally {
  await miniflare.dispose();
}
