// Imports every public subpath by package name in plain Node, which resolves the `default` condition, so the built
// dist (not the source the fixtures compile) is loaded and its exports are listed.
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
let failed = false;
for (const name of await readdir(join(root, 'packages'))) {
  const manifest = JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'));
  if (manifest.private) continue;
  for (const subpath of Object.keys(manifest.exports ?? {})) {
    if (subpath === './package.json') continue;
    const specifier = manifest.name + subpath.slice(1);
    try {
      const names = Object.keys(await import(specifier));
      if (names.length === 0) throw new Error('no exports');
      console.log(`${specifier}: ${names.sort().join(', ')}`);
    } catch (error) {
      failed = true;
      console.error(`${specifier}: ${error.message}`);
    }
  }
}
process.exitCode = failed ? 1 : 0;
