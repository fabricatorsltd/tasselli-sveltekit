// Fails when a runtime module of a Kit package (source or dist) imports a Node built-in, reads process or Buffer, or
// calls the global fetch. Subpaths marked "node-only" in package.json are exempt from the Node checks; packages whose
// subpaths are all "build-time" (dev dependencies that never ship to production) are skipped.
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isNodeBuiltin, nodeOnlyFiles } from './runtime-guard.mjs';

const root = resolve(import.meta.dirname, '..');
const nodeOnly = nodeOnlyFiles();
const specifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"`])([^'"`]+)\1/g;
const nodeGlobals = /(?<![.\w$])(?:process|Buffer|__dirname|__filename)\b(?!\s*:)|\b(?:globalThis|self|global)\s*\.\s*(?:process|Buffer)\b/;
// Checked on JavaScript only: in TypeScript `typeof fetch` names the type of the send port. Property access
// (upstream.fetch), object keys (fetch: ...) and an async method named fetch (a Durable Object's handler) are allowed;
// any other reference to the global is not.
const globalFetch = /(?<![.\w$])(?<!\basync\s+)fetch\b(?!\s*:)|\b(?:globalThis|self|window)\s*\.\s*fetch\b/;

const problems = [];
let checked = 0;
for (const name of await readdir(join(root, 'packages'))) {
  const directory = join(root, 'packages', name);
  const runtime = Object.values(JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).fabricators?.runtime ?? {});
  if (runtime.length && runtime.every((marking) => marking === 'build-time')) continue;
  for (const folder of ['src', 'dist']) {
    let entries;
    try {
      entries = await readdir(join(directory, folder), { recursive: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/\.(?:ts|js|mjs|svelte)$/.test(entry) || entry.endsWith('.d.ts') || /\.test\.ts$/.test(entry)) continue;
      const file = join(directory, folder, entry);
      // Only whole-line and block comments are dropped, so a '//' inside a string never hides code after it.
      const source = (await readFile(file, 'utf8')).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/(?!.*kit-allow-global-fetch).*$/gm, '');
      checked++;
      const where = relative(root, file);
      const exempt = nodeOnly.has(file);
      for (const [, , id] of source.matchAll(specifier)) {
        if (!exempt && isNodeBuiltin(id)) problems.push(`${where}: imports the Node built-in "${id}"`);
      }
      if (!exempt && nodeGlobals.test(source)) problems.push(`${where}: uses a Node global`);
      // A line may opt out with a kit-allow-global-fetch comment that names why (the default send port, browser code).
      if (/\.m?js$/.test(entry) && source.split('\n').some((line) => globalFetch.test(line.replace(/\/\/.*$/, '')) && !line.includes('kit-allow-global-fetch'))) {
        problems.push(`${where}: uses the global fetch; use the send port`);
      }
    }
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`runtime imports: ${checked} files checked, ${nodeOnly.size} node-only entry files exempt`);
}
