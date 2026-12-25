// Imports every public subpath by package name in plain Node (Svelte components, stylesheets and JSON files excepted), which resolves the `default` condition, so the built
// dist (not the source the fixtures compile) is loaded and its exports are listed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { build, createServer } from 'vite';

const root = resolve(import.meta.dirname, '..');
let failed = false;
for (const name of await readdir(join(root, 'packages'))) {
  const manifest = JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'));
  if (manifest.private) continue;
  for (const subpath of Object.keys(manifest.exports ?? {})) {
    if (subpath === './package.json') continue;
    const specifier = manifest.name + subpath.slice(1);
    // A stylesheet or a JSON file is a plain file target: it must exist, and a JSON file must parse.
    if (typeof manifest.exports[subpath] === 'string') {
      try {
        const text = await readFile(join(root, 'packages', name, manifest.exports[subpath]), 'utf8');
        if (subpath.endsWith('.json')) JSON.parse(text);
        console.log(`${specifier}: file present`);
      } catch (error) {
        failed = true;
        console.error(`${specifier}: ${error.message}`);
      }
      continue;
    }
    // A Svelte component cannot load in plain Node: check that the files it points to exist.
    if (typeof manifest.exports[subpath] === 'object' && manifest.exports[subpath].default?.endsWith('.svelte')) {
      try {
        for (const target of Object.values(manifest.exports[subpath])) await access(join(root, 'packages', name, target));
        console.log(`${specifier}: component and types present`);
      } catch (error) {
        failed = true;
        console.error(`${specifier}: ${error.message}`);
      }
      continue;
    }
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
// Every bin starts and prints its usage.
for (const name of await readdir(join(root, 'packages'))) {
  const manifest = JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'));
  for (const [bin, file] of Object.entries(manifest.bin ?? {})) {
    const result = spawnSync(process.execPath, [join(root, 'packages', name, file), '--help'], { encoding: 'utf8' });
    if (result.status === 0 && result.stdout.includes('Usage')) console.log(`${bin}: starts`);
    else {
      failed = true;
      console.error(`${bin}: exit ${result.status} ${result.stderr}`);
    }
  }
}

// The development store is in a Vite development server and not in a production build: there the same call throws.
const entry = 'virtual:development-store';
const code = `import { namespacedStore } from '@tasselli/sveltekit-bff/context'; import { developmentContextStore } from '@tasselli/sveltekit-bff/context/development'; export const store = namespacedStore(developmentContextStore(), 'dev');`;
const plugins = [svelte(), { name: 'entry', resolveId: (id) => (id === entry ? `\0${entry}` : null), load: (id) => (id === `\0${entry}` ? code : null) }];
try {
  const server = await createServer({ root, configFile: false, logLevel: 'error', plugins, server: { middlewareMode: true } });
  try {
    assert.equal((await server.ssrLoadModule(entry)).store.development, true);
  } finally {
    await server.close();
  }
  // The development server set it, and a build would take the condition from it.
  delete process.env.NODE_ENV;
  const { output } = await build({ root, configFile: false, logLevel: 'error', plugins, ssr: { noExternal: true }, build: { ssr: true, write: false, rolldownOptions: { input: entry } } });
  const built = output.map((chunk) => chunk.code ?? '').join('\n');
  assert.doesNotMatch(built, /tasselli\.contextStore\.development/, 'the store is not in the build');
  await assert.rejects(import(`data:text/javascript,${encodeURIComponent(built)}`), /vite dev only/);
  console.log('development store: in vite dev, and a build that calls it does not load');
} catch (error) {
  failed = true;
  console.error(`development store: ${error.message}`);
}

process.exitCode = failed ? 1 : 0;
