// Release preflight: checks the publishable packages against the release rules (scripts/release-lib.mjs), packs each
// one from its built dist, checks that every export target, README.md and LICENSE are in the tarball, and runs
// `npm publish --dry-run` on each tarball in dependency order. Writes the tarballs, release.json and SHA256SUMS to the
// output directory, which must be new, empty or hold only a previous preflight's files. Run `npm run build` first.
// Needs no npm login and publishes nothing.
//
//   node scripts/release-preflight.mjs [--tag v<version>] [--out <directory>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkManifests, distTag, prepareOutput, publishOrder, registry, registryState } from './release-lib.mjs';

const root = resolve(import.meta.dirname, '..');
const { values } = parseArgs({ options: { tag: { type: 'string' }, out: { type: 'string', default: join(root, '.artifacts', 'release') } } });

const manifests = [];
const directories = new Map();
for (const name of (await readdir(join(root, 'packages'))).sort()) {
  const manifest = JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'));
  if (manifest.private) fail([`${manifest.name}: marked private; every package under packages/ is released`]);
  manifests.push(manifest);
  directories.set(manifest.name, join(root, 'packages', name));
}

const problems = checkManifests(manifests, { tag: values.tag });
if (problems.length) fail(problems);
const order = publishOrder(manifests);
const version = manifests[0].version;
const tag = distTag(version);
console.log(`release ${version} (dist-tag ${tag}), order: ${order.map((manifest) => manifest.name).join(', ')}`);

// The public registry, whatever scope mapping a user config holds.
const env = { ...process.env, npm_config_registry: registry };
const out = await prepareOutput(values.out, { root }).catch((error) => fail([error.message]));
const packages = [];
for (const manifest of order) {
  const [packed] = JSON.parse(execFileSync('npm', ['pack', '--json', '--silent', '--pack-destination', out], { cwd: directories.get(manifest.name), env, encoding: 'utf8' }));
  const listed = new Set(packed.files.map((file) => file.path));
  const required = ['package.json', 'README.md', 'LICENSE', ...exportTargets(manifest.exports), ...Object.values(manifest.bin ?? {})];
  const missing = required.map((file) => file.replace(/^\.\//, '')).filter((file) => !listed.has(file));
  if (missing.length) fail(missing.map((file) => `${manifest.name}: ${file} is not in the tarball`));

  const file = join(out, packed.filename);
  const data = await readFile(file);
  const sha512 = `sha512-${createHash('sha512').update(data).digest('base64')}`;
  if (sha512 !== packed.integrity) fail([`${manifest.name}: the tarball on disk does not match the integrity npm pack reported`]);
  const { published } = await registryState(manifest.name, version).catch((error) => fail([error.message]));
  if (published) {
    // A rerun after a partial release: the version is public already, so it must be these exact bytes.
    if (published.dist?.integrity !== sha512) fail([`${manifest.name}@${version} is already published with other contents`]);
    console.log(`${manifest.name}@${version}: already published with the same tarball`);
  } else {
    execFileSync('npm', ['publish', file, '--dry-run', '--loglevel', 'warn', '--tag', tag, '--access', 'public', '--registry', registry], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  }
  packages.push({ name: manifest.name, file: basename(file), sha256: createHash('sha256').update(data).digest('hex'), integrity: sha512 });
  console.log(`${manifest.name}@${version}: ${packed.filename}, ${packed.files.length} files, ${packed.size} bytes`);
}

await writeFile(join(out, 'release.json'), `${JSON.stringify({ version, tag: `v${version}`, distTag: tag, packages }, null, 2)}\n`);
await writeFile(join(out, 'SHA256SUMS'), packages.map((entry) => `${entry.sha256}  ${entry.file}\n`).join(''));
console.log(`preflight passed: ${packages.length} packages in ${out}`);
console.log('Before the first v* tag: the npmjs-push environment (required reviewers, v* tags only) and the v* tag ruleset must exist; the publish gate refuses otherwise.');

function exportTargets(exports) {
  if (typeof exports === 'string') return [exports];
  if (!exports || typeof exports !== 'object') return [];
  return Object.values(exports).flatMap(exportTargets);
}

function fail(lines) {
  console.error(lines.join('\n'));
  process.exit(1);
}
