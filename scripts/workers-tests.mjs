// Runs the Workers-safe unit tests inside workerd (Miniflare) with Node.js compatibility off, so a node:* import in
// the bundle fails to load. Test files named *.workers.test.ts run only here, with the Durable Object bindings below in
// globalThis.__kitWorkersEnv. Test files named *.node.test.ts are Node-only (or use Vitest features the shim lacks: describe, expect, vi), *.component.test.ts (jsdom) and *.ssr.test.ts (Svelte compiler) need Vite plugins; all are skipped here.
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { sourceAliases } from './source-aliases.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, '.artifacts', 'workers-tests');
const packages = ['tasselli-presentation', 'tasselli-seo', 'tasselli-bff', 'tasselli-ui-core', 'tasselli-sveltekit-presentation', 'tasselli-sveltekit-bff', 'tasselli-sveltekit-seo', 'tasselli-sveltekit-ui'];

const files = [];
for (const name of packages) {
  const directory = join(root, 'packages', name, 'src');
  for (const entry of await readdir(directory, { recursive: true })) {
    if (entry.endsWith('.test.ts') && !/\.(?:node|component|ssr)\.test\.ts$/.test(entry)) files.push(join(directory, entry));
  }
}
files.sort();

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const shim = join(root, 'scripts', 'workers', 'vitest-shim.mjs');
const entry = join(out, 'entry.mjs');
const marker = 'virtual:begin-file?';
await writeFile(
  entry,
  [
    `import { runAll } from ${JSON.stringify(shim)};`,
    `export { ContextStoreObject } from ${JSON.stringify(join(root, 'packages', 'tasselli-bff', 'src', 'context-durable-object.ts'))};`,
    ...files.flatMap((file) => {
      const name = relative(root, file);
      return [`import ${JSON.stringify(marker + encodeURIComponent(name))};`, `import ${JSON.stringify(file)};`];
    }),
    'export default { async fetch(request, env) { globalThis.__kitWorkersEnv = env; return Response.json(await runAll()); } };',
    '',
  ].join('\n'),
);

await build({
  configFile: false,
  root,
  logLevel: 'warn',
  resolve: { alias: [{ find: /^vitest$/, replacement: shim }, ...sourceAliases()] },
  ssr: {
    target: 'webworker',
    noExternal: true,
    resolve: { conditions: ['workerd', 'worker', 'import', 'default'], externalConditions: ['workerd', 'worker'] },
  },
  plugins: [
    {
      name: 'begin-file',
      enforce: 'pre',
      // The Kit packages declare "sideEffects": false; test files only register tests, so keep them.
      resolveId: (id) => (id.startsWith(marker) ? `\0${id}` : id.endsWith('.test.ts') ? { id, moduleSideEffects: true } : null),
      load: (id) =>
        id.startsWith(`\0${marker}`)
          ? `import { beginFile } from ${JSON.stringify(shim)}; beginFile(${JSON.stringify(decodeURIComponent(id.slice(marker.length + 1)))});`
          : null,
    },
  ],
  build: { ssr: entry, outDir: out, emptyOutDir: false, target: 'es2022', minify: false, rolldownOptions: { output: { entryFileNames: 'worker.mjs' } } },
});

// Since compatibility date 2026-09-01 workerd enables Node.js compatibility by default; both opt-out flags keep
// node:* modules out of these workers.
const workerOptions = (options) =>
  convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: '2026-11-01',
    compatibilityFlags: ['no_nodejs_compat', 'no_nodejs_compat_v2'],
    ...options,
  });

// Canary: the same setup must refuse a worker that imports a Node built-in, or the run below proves nothing.
const canary = new Miniflare(workerOptions({ script: "import 'node:crypto'; export default { fetch: () => new Response('loaded') };" }));
const canaryLoaded = await canary.dispatchFetch('http://tests.local/').then(() => true, () => false);
await canary.dispose().catch(() => undefined);
if (canaryLoaded) throw new Error('workerd loaded a node:* import; the Workers check would not catch one.');
console.log('workerd: the canary importing node:crypto was refused, as expected');

const miniflare = new Miniflare(
  workerOptions({ scriptPath: join(out, 'worker.mjs'), durableObjects: { CONTEXT_STORE: { className: 'ContextStoreObject', useSQLite: true } } }),
);
let results;
try {
  results = await (await miniflare.dispatchFetch('http://tests.local/')).json();
} finally {
  await miniflare.dispose();
}

let failed = 0;
for (const result of results) {
  if (result.ok) continue;
  failed++;
  console.error(`FAIL ${result.file} > ${result.name}\n${result.error}\n`);
}
console.log(`workerd: ${results.length - failed} passed, ${failed} failed, ${files.length} files`);
if (results.length === 0) throw new Error('No tests ran in workerd.');
process.exitCode = failed ? 1 : 0;
