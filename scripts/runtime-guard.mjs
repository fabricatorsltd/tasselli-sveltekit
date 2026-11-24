// A Vite plugin for the consumer fixtures: the build fails when a Kit runtime module imports a Node built-in,
// unless the module belongs to a subpath its package.json marks "node-only".
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const builtins = new Set(builtinModules);

/** Dist files of every subpath marked node-only, and the source files they are built from. */
export function nodeOnlyFiles() {
  const files = new Set();
  for (const name of readdirSync(join(root, 'packages'))) {
    const directory = join(root, 'packages', name);
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    for (const [subpath, runtime] of Object.entries(manifest.fabricators?.runtime ?? {})) {
      if (runtime !== 'node-only') continue;
      const target = manifest.exports?.[subpath];
      for (const file of Object.values(target ?? {})) {
        files.add(resolve(directory, file));
        if (/^\.\/dist\/.+\.js$/.test(file)) files.add(resolve(directory, file.replace('./dist/', 'src/').replace(/\.js$/, '.ts')));
      }
    }
  }
  return files;
}

export function isNodeBuiltin(id) {
  return id.startsWith('node:') || builtins.has(id.split('/')[0]);
}

export function kitRuntimeGuard() {
  const packages = realpathSync(join(root, 'packages')) + sep;
  const allowed = nodeOnlyFiles();
  return {
    name: 'kit-runtime-guard',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer || !isNodeBuiltin(source)) return null;
      let file = importer.split('?')[0];
      try {
        file = realpathSync(file);
      } catch {
        return null;
      }
      if (file.startsWith(packages) && !file.includes(`${sep}node_modules${sep}`) && !allowed.has(file)) {
        this.error(`Kit runtime module ${file.slice(packages.length)} imports the Node built-in "${source}".`);
      }
      return null;
    },
  };
}
