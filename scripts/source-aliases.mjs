// Vite aliases from every public Kit subpath to its TypeScript source, so the Kit's own tests never import a stale
// dist. Consumers resolve the package exports, which point at dist.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

export function sourceAliases() {
  const aliases = [];
  for (const name of readdirSync(join(root, 'packages'))) {
    const directory = join(root, 'packages', name);
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const built = typeof target === 'object' ? target.default : undefined;
      if (!built?.startsWith('./dist/')) continue;
      const specifier = manifest.name + subpath.slice(1);
      const source = join(directory, built.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts'));
      aliases.push({ find: new RegExp(`^${specifier.replace(/[/.]/g, '\\$&')}$`), replacement: source });
    }
  }
  return aliases;
}
