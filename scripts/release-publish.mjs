// The publish step of .github/workflows/publish.yaml. Publishes the tarballs the verify job packed, with npm trusted
// publishing (OIDC), in dependency order. Trusts nothing in the artifact but the bytes listed in SHA256SUMS: names,
// versions and order come from each tarball's own package.json and the release rules, checked against the tag. A
// version that is already public is skipped when it holds the same bytes, so a rerun after a partial release finishes
// it. Node built-ins and npm only; the job runs it without npm ci. Trusted publishing needs Node 22.14.0 and npm
// 11.5.1 or later.
//
//   node scripts/release-publish.mjs --tag v<version> --dir <artifact directory> [--dry-run]
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkManifests, distTag, publishOrder, publishWithRetry, registry, registryState, tagVersion } from './release-lib.mjs';

const atLeast = (actual, minimum) => {
  const [a, b] = [actual, minimum].map((text) => text.split('-')[0].split('.').map(Number));
  return a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2];
};

const { values } = parseArgs({ options: { tag: { type: 'string' }, dir: { type: 'string' }, 'dry-run': { type: 'boolean', default: false } } });
const version = tagVersion(values.tag);
const dir = resolve(values.dir ?? '');

const sums = new Map();
for (const line of (await readFile(join(dir, 'SHA256SUMS'), 'utf8')).split('\n').filter(Boolean)) {
  const match = /^([0-9a-f]{64}) {2}(tasselli-sveltekit-[a-z]+-[0-9A-Za-z.-]+\.tgz)$/.exec(line);
  if (!match) fail(`SHA256SUMS: unexpected line ${JSON.stringify(line)}`);
  sums.set(match[2], match[1]);
}
const tarballs = (await readdir(dir)).filter((file) => file.endsWith('.tgz')).sort();
if (tarballs.length !== sums.size || tarballs.some((file) => !sums.has(file))) fail('the tarballs do not match SHA256SUMS');

const entries = [];
for (const file of tarballs) {
  const path = join(dir, file);
  const data = await readFile(path);
  if (createHash('sha256').update(data).digest('hex') !== sums.get(file)) fail(`${file}: sha256 does not match SHA256SUMS`);
  const manifest = JSON.parse(execFileSync('tar', ['-xzOf', path, 'package/package.json'], { encoding: 'utf8' }));
  entries.push({ manifest, path, integrity: `sha512-${createHash('sha512').update(data).digest('base64')}` });
}

const manifests = entries.map((entry) => entry.manifest);
const problems = checkManifests(manifests, { tag: values.tag });
if (problems.length) fail(problems.join('\n'));
if (manifests[0].version !== version) fail(`the packages are ${manifests[0].version}, the tag names ${version}`);
const tag = distTag(version);
const byName = new Map(entries.map((entry) => [entry.manifest.name, entry]));
const order = publishOrder(manifests).map((manifest) => byName.get(manifest.name));
// Checked after the artifact, so a wrong artifact is refused on any npm; nothing is published before this check.
const npmVersion = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim();
if (!atLeast(process.versions.node, '22.14.0')) fail(`Node ${process.versions.node} is older than 22.14.0`);
if (!atLeast(npmVersion, '11.5.1')) fail(`npm ${npmVersion} is older than 11.5.1`);
console.log(`publishing ${version} with dist-tag ${tag}: ${order.map((entry) => entry.manifest.name).join(', ')}`);

for (const { manifest, path, integrity } of order) {
  const { published } = await registryState(manifest.name, version).catch((error) => fail(error.message));
  if (published) {
    if (published.dist?.integrity !== integrity) fail(`${manifest.name}@${version} is already published with other contents`);
    console.log(`${manifest.name}@${version}: already published with the same tarball, skipped`);
    continue;
  }
  const dryRun = values['dry-run'] ? ['--dry-run'] : [];
  const args = ['publish', path, ...dryRun, '--tag', tag, '--access', 'public', '--registry', registry];
  await publishWithRetry(() => npm(args)).catch((error) => fail(`${manifest.name}@${version}: ${error.message}`));
  console.log(`${manifest.name}@${version}: ${dryRun.length ? 'dry run passed' : 'published'}`);
}

// Runs npm with its output shown, and returns its exit status and stderr.
async function npm(args) {
  const child = spawn('npm', args, { stdio: ['inherit', 'inherit', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text) => {
    stderr += text;
    process.stderr.write(text);
  });
  const [status] = await once(child, 'close');
  return { status, stderr };
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
