// Fails when a runtime module of a Kit package (source or dist) imports a Node built-in, reads process or Buffer, or
// calls the global fetch. Subpaths marked "node-only" in package.json are exempt from the Node checks.
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { isNodeBuiltin, nodeOnlyFiles } from './runtime-guard.mjs';

const root = resolve(import.meta.dirname, '..');
const nodeOnly = nodeOnlyFiles();
const specifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"])([^'"]+)\1/g;
const nodeGlobals = /(?<![.\w$])(?:process|Buffer|__dirname|__filename)\s*[.[(]/;
const globalFetch = /(?<![.\w$])fetch\s*\(/;

const problems = [];
let checked = 0;
for (const name of await readdir(join(root, 'packages'))) {
  const directory = join(root, 'packages', name);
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
      const source = (await readFile(file, 'utf8')).replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');
      checked++;
      const where = relative(root, file);
      const exempt = nodeOnly.has(file);
      for (const [, , id] of source.matchAll(specifier)) {
        if (!exempt && isNodeBuiltin(id)) problems.push(`${where}: imports the Node built-in "${id}"`);
      }
      if (!exempt && nodeGlobals.test(source)) problems.push(`${where}: uses a Node global`);
      if (globalFetch.test(source)) problems.push(`${where}: calls the global fetch; use the send port`);
    }
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`runtime imports: ${checked} files checked, ${nodeOnly.size} node-only entry files exempt`);
}
