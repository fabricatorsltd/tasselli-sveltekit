// Fails when a runtime module of a Kit package (source or dist) imports a Node built-in, reads process or Buffer, or
// calls the global fetch. Subpaths marked "node-only" in package.json are exempt from the Node checks; packages whose
// subpaths are all "build-time" (dev dependencies that never ship to production) are skipped.
// It also fails when the framework-free code (source and dist, declarations included) names a module outside a short list
// (types and `declare module` included), itself or through a relative import or another Kit package, or when the manifest
// of a framework-free package does. An import of these that leads to no file fails too, and so does an expected folder without files:
// neither would be checked. The packages a browser bundles must not reach the BFF.
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { isNodeBuiltin, nodeOnlyFiles } from './runtime-guard.mjs';
import { sourceAliases } from './source-aliases.mjs';

const root = resolve(import.meta.dirname, '..');
const nodeOnly = nodeOnlyFiles();
const specifier = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(['"`])([^'"`]+)\1/g;
const nodeGlobals = /(?<![.\w$])(?:process|Buffer|__dirname|__filename)\b(?!\s*:)|\b(?:globalThis|self|global)\s*\.\s*(?:process|Buffer)\b/;
// Checked on JavaScript only: in TypeScript `typeof fetch` names the type of the send port. Property access
// (upstream.fetch), object keys (fetch: ...) and an async method named fetch (a Durable Object's handler) are allowed;
// any other reference to the global is not.
const globalFetch = /(?<![.\w$])(?<!\basync\s+)fetch\b(?!\s*:)|\b(?:globalThis|self|window)\s*\.\s*fetch\b/;

// The packages the framework-free code may name. A node-only file may name the Node built-ins and their types too.
const core = /^(?:@tasselli\/(?:presentation|seo|bff|ui-core)|web-vitals)(?:\/|$)/;
const allowed = (file, id) => (id.startsWith('.') ? !id.endsWith('.svelte') : core.test(id) || (nodeOnly.has(file) && (id === 'node' || isNodeBuiltin(id))));

// The folders that hold the framework-free code, in src and in dist (built before this check); '.' is the whole package.
const expectedFolders = {
  'tasselli-presentation': ['.'],
  'tasselli-seo': ['.'],
  'tasselli-bff': ['.'],
  'tasselli-ui-core': ['.'],
  'tasselli-sveltekit-bff': ['internal'],
};
const browserPackages = ['tasselli-presentation', 'tasselli-ui-core'];
const server = /^@tasselli\/(?:sveltekit-)?bff(?:\/|$)/;
const aliases = sourceAliases();

const problems = [];
let checked = 0;
let frameworkFree = 0;
const foundFolders = new Set();
const seen = new Set();

// Only whole-line and block comments are dropped, so a '//' inside a string never hides code after it.
const code = (text) => text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/(?!.*kit-allow-global-fetch).*$/gm, '');

// The file behind an import: a declaration leads to declarations, a module to a module, a Kit package to its source.
async function readImport(from, id) {
  const path = id.startsWith('.') ? resolve(dirname(from), id) : aliases.find(({ find }) => find.test(id))?.replacement;
  if (!path) return [];
  const stem = path.replace(/(?:\.d)?\.(?:ts|js|mjs)$/, '');
  const declarations = from.endsWith('.d.ts') && id.startsWith('.') && !id.endsWith('.json');
  const candidates = declarations ? [`${stem}.d.ts`, `${stem}/index.d.ts`] : [path, `${stem}.ts`, `${stem}.js`, `${path}/index.ts`, `${path}/index.js`];
  for (const file of candidates) {
    try {
      return [file, await readFile(file, 'utf8')];
    } catch {
      // The next candidate.
    }
  }
  return [];
}

// Every module a file names. Parsed, since text between quotes can look like an import.
function namedModules(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const ids = [...source.typeReferenceDirectives, ...source.referencedFiles].map((reference) => reference.fileName);
  const visit = (node) => {
    let name;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) name = node.moduleSpecifier;
    else if (ts.isExternalModuleReference(node)) name = node.expression;
    else if (ts.isImportTypeNode(node)) name = node.argument.literal;
    else if (ts.isModuleDeclaration(node)) name = node.name;
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === 'require')) name = node.arguments[0];
    if (name && ts.isStringLiteralLike(name)) ids.push(name.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ids;
}

async function frameworkImports(file, text, chain) {
  seen.add(file);
  for (const id of namedModules(file, text)) {
    if (!allowed(file, id)) {
      problems.push(`${chain}: imports "${id}" in framework-free code`);
      continue;
    }
    if (!id.startsWith('.') && !id.startsWith('@tasselli/')) continue;
    const [next, source] = await readImport(file, id);
    if (!next) problems.push(`${chain}: imports "${id}", which leads to no file`);
    else if (!seen.has(next)) await frameworkImports(next, source, `${chain} > ${relative(root, next)}`);
  }
}

for (const name of await readdir(join(root, 'packages'))) {
  const directory = join(root, 'packages', name);
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
  const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies });
  if (expectedFolders[name]?.includes('.')) {
    for (const id of dependencies) if (!core.test(id)) problems.push(`${join('packages', name, 'package.json')}: names "${id}" in a framework-free package`);
  }
  if (browserPackages.includes(name)) {
    for (const id of dependencies) if (server.test(id)) problems.push(`${join('packages', name, 'package.json')}: names "${id}" in a package for the browser`);
  }
  const runtime = Object.values(manifest.fabricators?.runtime ?? {});
  if (runtime.length && runtime.every((marking) => marking === 'build-time')) continue;
  for (const folder of ['src', 'dist']) {
    let entries;
    try {
      entries = await readdir(join(directory, folder), { recursive: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!/\.(?:ts|js|mjs|svelte)$/.test(entry) || /\.test\.ts$/.test(entry)) continue;
      const file = join(directory, folder, entry);
      const free = expectedFolders[name]?.find((expected) => expected === '.' || expected === entry.split(sep)[0]);
      if (free) {
        frameworkFree++;
        foundFolders.add(join(name, folder, free));
        if (!seen.has(file)) await frameworkImports(file, await readFile(file, 'utf8'), relative(root, file));
      }
      const source = code(await readFile(file, 'utf8'));
      const where = relative(root, file);
      if (browserPackages.includes(name)) {
        for (const [, , id] of source.matchAll(specifier)) if (server.test(id)) problems.push(`${where}: imports "${id}" in a package for the browser`);
      }
      if (entry.endsWith('.d.ts')) continue;
      checked++;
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

for (const [name, folders] of Object.entries(expectedFolders)) {
  for (const path of ['src', 'dist'].flatMap((folder) => folders.map((expected) => join(name, folder, expected)))) {
    if (!foundFolders.has(path)) problems.push(`${join('packages', path)}: no framework-free files found`);
  }
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`runtime imports: ${checked} files checked, ${nodeOnly.size} node-only entry files exempt, ${frameworkFree} files free of SvelteKit`);
}
