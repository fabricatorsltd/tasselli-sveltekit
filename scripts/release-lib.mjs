// Release rules shared by the local preflight (scripts/release-preflight.mjs) and the publish job
// (scripts/release-publish.mjs). Node built-ins only: the publish job runs it without npm ci.

export const registry = 'https://registry.npmjs.org/';
export const repositoryUrl = 'git+https://github.com/fabricatorsltd/tasselli-sveltekit.git';
export const license = 'MPL-2.0';
const namePattern = /^@tasselli\/sveltekit-[a-z]+$/;
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

// The dist-tag of a version: a prerelease goes to `next`, so `latest` only ever names a release.
export function distTag(version) {
  return version.includes('-') ? 'next' : 'latest';
}

// Reads a package's registry document: the published version entry, if any, and the version `latest` names. Refuses a
// release below `latest`, which an explicit `--tag latest` would otherwise move backwards.
export async function registryState(name, version) {
  const response = await fetch(new URL(name.replace('/', '%2f'), registry));
  if (response.status === 404) return { published: undefined };
  if (!response.ok) throw new Error(`${name}: the registry answered ${response.status}`);
  const document = await response.json();
  const latest = document['dist-tags']?.latest;
  const published = document.versions?.[version];
  if (!published && distTag(version) === 'latest' && latest && below(version, latest)) {
    throw new Error(`${name}@${version} is below latest (${latest}); publish it by hand with another dist-tag`);
  }
  return { published };
}

function below(version, other) {
  const [a, b] = [version, other].map((text) => text.split('-')[0].split('.').map(Number));
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] < b[index];
  return false;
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
  for (const manifest of manifests) {
    const at = manifest.name;
    if (!namePattern.test(manifest.name ?? '')) problems.push(`${at}: name is not @tasselli/sveltekit-*`);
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
