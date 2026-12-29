// Node-only (reads the sources). What the framework-free code reaches, types included, names no framework.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { expect, it } from 'vitest';

const packages = resolve(import.meta.dirname, '../../..');
const specifier = /\b(?:from|import)\s*\(?\s*(['"])([^'"]+)\1/g;
const framework = /^(?:svelte|@sveltejs|\$app|\$env)(?:\/|$)|\.svelte$/;
const sources = (folder: string) => readdirSync(join(packages, folder)).filter((name) => name.endsWith('.ts') && !/\.test\.ts$|\.d\.ts$/.test(name)).map((name) => join(packages, folder, name));

// The TypeScript files of the ui package that are the Svelte side of the split.
const svelteSide = ['confirm.ts', 'context.ts', 'props.ts', 'workflow-form.ts'];

function frameworkImports(entries: string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, , id] of readFileSync(file, 'utf8').matchAll(specifier)) {
      if (framework.test(id!)) found.push(`${relative(packages, file)}: ${id}`);
      if (!id!.startsWith('.') || id!.endsWith('.json')) continue;
      const target = join(dirname(file), id!.replace(/\.js$/, '.ts'));
      if (existsSync(target)) queue.push(target);
      else if (!framework.test(id!)) found.push(`${relative(packages, file)}: ${id} is not a source file`);
    }
  }
  return found;
}

it.each([
  ['the core of ui', sources('tasselli-sveltekit-ui/src/core')],
  ['the core of seo', sources('tasselli-sveltekit-seo/src/core')],
  ['presentation', sources('tasselli-sveltekit-presentation/src')],
  ['the other files of ui', sources('tasselli-sveltekit-ui/src').filter((file) => !svelteSide.some((name) => file.endsWith(`/src/${name}`) || file.endsWith(`\\src\\${name}`)))],
])('%s reaches no framework', (_what, files) => {
  expect(files).not.toHaveLength(0);
  expect(frameworkImports(files)).toEqual([]);
});

it('finds the framework in the Svelte side', () => {
  for (const name of svelteSide) expect(frameworkImports([join(packages, 'tasselli-sveltekit-ui/src', name)]), name).not.toEqual([]);
});
