// Release rules shared by the local preflight (scripts/release-preflight.mjs) and the publish job
// (scripts/release-publish.mjs). Node built-ins only: the publish job runs it without npm ci.
import { mkdir, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, parse, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

export const registry = 'https://registry.npmjs.org/';
export const repositoryUrl = 'git+https://github.com/fabricatorsltd/tasselli-sveltekit.git';
export const license = 'MPL-2.0';
// The release is exactly these packages; any other set is refused.
export const expectedPackages = ['bff', 'presentation', 'seo', 'sveltekit-bff', 'sveltekit-presentation', 'sveltekit-seo', 'sveltekit-tools', 'sveltekit-ui', 'ui-core'].map((name) => `@tasselli/${name}`);
const namePattern = /^@tasselli\/[a-z]+(?:-[a-z]+)*$/;
// The file name npm gives the tarball of such a package.
export const tarballPattern = /^tasselli-[a-z]+(?:-[a-z]+)*-\d[0-9A-Za-z.-]*\.tgz$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

// The dist-tag of a version: a prerelease goes to `next`, and a patch of an older line to `release-X.Y`, so `latest`
// only ever names the newest release. `latest` is the version that tag names now, if any.
export function distTag(version, latest) {
  if (version.includes('-')) return 'next';
  return latest && below(version, latest) ? `release-${version.split('.').slice(0, 2).join('.')}` : 'latest';
}

// Reads a package's registry document: the published version entry, if any, and the dist-tag the version goes to.
export async function registryState(name, version) {
  const response = await fetch(new URL(name.replace('/', '%2f'), registry));
  if (response.status === 404) return { published: undefined, tag: distTag(version) };
  if (!response.ok) throw new Error(`${name}: the registry answered ${response.status}`);
  const document = await response.json();
  return { published: document.versions?.[version], tag: distTag(version, document['dist-tags']?.latest) };
}

function below(version, other) {
  const [a, b] = [version, other].map((text) => text.split('-')[0].split('.').map(Number));
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] < b[index];
  return false;
}

// Runs `publish`, which resolves to npm's exit status and stderr. npm records the provenance in the public Sigstore
// log before it uploads the package, and that log sometimes answers 500: nothing is published then, so only that
// failure is tried again, after each of the delays (seconds).
export async function publishWithRetry(publish, { delays = [30, 60, 120, 240], wait = (seconds) => sleep(seconds * 1000), log = console.log } = {}) {
  for (let attempt = 0; ; attempt++) {
    const { status, stderr } = await publish();
    if (status === 0) return;
    const transient = /\bcode TLOG_CREATE_ENTRY_ERROR\b/.test(stderr) && /\(5\d\d\)/.test(stderr);
    if (!transient || attempt === delays.length) throw new Error(`npm publish failed (exit ${status}) after ${attempt + 1} attempt(s)`);
    log(`the Sigstore transparency log failed; trying again in ${delays[attempt]} s`);
    await wait(delays[attempt]);
  }
}

// Returns the version a release tag names, or throws when the tag is not `v<semver>`.
export function tagVersion(tag) {
  const version = typeof tag === 'string' && tag.startsWith('v') ? tag.slice(1) : '';
  if (!versionPattern.test(version)) throw new Error(`release tag ${JSON.stringify(tag)} is not v<semver>`);
  return version;
}

// Checks the manifests of a release against the release rules and returns the problems found; with `tag`, also that the
// tag names the shared version.
export function checkManifests(manifests, { tag } = {}) {
  const problems = [];
  const names = new Set(manifests.map((manifest) => manifest.name));
  const missing = expectedPackages.filter((name) => !names.has(name));
  const unexpected = manifests.map((manifest) => manifest.name).filter((name) => !expectedPackages.includes(name));
  if (missing.length) problems.push(`the release lacks ${missing.join(', ')}`);
  if (unexpected.length) problems.push(`the release holds packages outside the expected set: ${unexpected.join(', ')}`);
  if (names.size !== manifests.length) problems.push('the release holds a package twice');
  const versions = new Set(manifests.map((manifest) => manifest.version));
  if (versions.size !== 1) problems.push(`packages must share one version, found ${[...versions].join(', ')}`);
  const [version] = versions;
  if (!versionPattern.test(version ?? '')) problems.push(`version ${JSON.stringify(version)} is not semver`);
  if (tag !== undefined) {
    try {
      if (tagVersion(tag) !== version) problems.push(`release tag ${tag} does not match the package version ${version}`);
    } catch (error) {
      problems.push(error.message);
    }
  }
  const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  for (const manifest of manifests) {
    const at = manifest.name;
    // Hosts read the Tasselli ranges in the SvelteKit package: it repeats those of the package that holds the code.
    const core = byName.get(at?.replace('@tasselli/sveltekit-', '@tasselli/').replace(/\/ui$/, '/ui-core'));
    if (core && !isDeepStrictEqual(manifest.fabricators?.tasselli, core.fabricators?.tasselli)) problems.push(`${at}: fabricators.tasselli differs from that of ${core.name}`);
    if (!namePattern.test(manifest.name ?? '')) problems.push(`${at}: name is not @tasselli/<name>`);
    if (manifest.private) problems.push(`${at}: marked private`);
    if (manifest.license !== license) problems.push(`${at}: license ${manifest.license} is not ${license}`);
    if (manifest.publishConfig?.registry !== registry) problems.push(`${at}: publishConfig.registry is not ${registry}`);
    if (manifest.publishConfig?.access !== 'public') problems.push(`${at}: publishConfig.access is not public`);
    if (manifest.repository?.url !== repositoryUrl) problems.push(`${at}: repository.url is not ${repositoryUrl}`);
    if (manifest.repository?.directory !== `packages/tasselli-${manifest.name?.slice('@tasselli/'.length)}`) {
      problems.push(`${at}: repository.directory ${manifest.repository?.directory} does not match the package`);
    }
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [dependency, range] of Object.entries(manifest[field] ?? {})) {
        if (dependency.startsWith('@tasselli/') && !names.has(dependency)) problems.push(`${at}: ${field} names ${dependency}, which is not in the release`);
        if (names.has(dependency) && range !== version) problems.push(`${at}: ${field} pins ${dependency} at ${range}, not ${version}`);
      }
    }
  }
  return problems;
}

// Orders the packages so that each one comes after every Kit package it depends on or peers with. Ties keep name order,
// so the order is the same on every run.
export function publishOrder(manifests) {
  const byName = new Map(manifests.map((manifest) => [manifest.name, manifest]));
  const order = [];
  const state = new Map();
  const visit = (name, path) => {
    if (state.get(name) === 'done') return;
    if (state.get(name) === 'visiting') throw new Error(`dependency cycle: ${[...path, name].join(' -> ')}`);
    state.set(name, 'visiting');
    const manifest = byName.get(name);
    const dependencies = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies, ...manifest.optionalDependencies })
      .filter((dependency) => byName.has(dependency))
      .sort();
    for (const dependency of dependencies) visit(dependency, [...path, name]);
    state.set(name, 'done');
    order.push(manifest);
  };
  for (const name of [...byName.keys()].sort()) visit(name, []);
  return order;
}

const isOutputFile = (name) => name === 'SHA256SUMS' || name === 'release.json' || tarballPattern.test(name);

// Makes `out` an empty output directory for the preflight and returns its absolute path. Refuses the file system root,
// the home folder, the repository root and any folder above one of them, and a folder that holds anything but a
// previous preflight's files; deletes only those files, never a tree.
export async function prepareOutput(out, { root, home = homedir() } = {}) {
  if (typeof out !== 'string' || !out.trim()) throw new Error('--out is empty');
  const target = resolve(out);
  // True when `folder` is `target` or lies inside it, that is when `target` is `folder` or above it.
  const isAbove = (folder) => {
    const path = relative(target, resolve(folder));
    return path === '' || (!path.startsWith('..') && !isAbsolute(path));
  };
  if (target === parse(target).root) throw new Error(`--out ${target} is the file system root`);
  for (const [label, folder] of [['home folder', home], ['repository root', root]]) {
    if (folder && isAbove(folder)) throw new Error(`--out ${target} is the ${label} or above it`);
  }
  let entries = [];
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const foreign = entries.filter((entry) => !entry.isFile() || !isOutputFile(entry.name)).map((entry) => entry.name);
  if (foreign.length) throw new Error(`--out ${target} holds files a preflight did not write: ${foreign.slice(0, 5).join(', ')}`);
  for (const entry of entries) await rm(resolve(target, entry.name));
  await mkdir(target, { recursive: true });
  return target;
}
