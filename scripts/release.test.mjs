import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, parse, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkManifests, expectedPackages, prepareOutput } from './release-lib.mjs';

const root = resolve(import.meta.dirname, '..');
const manifests = await Promise.all(
  (await readdir(join(root, 'packages'))).sort().map(async (name) => JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'))),
);

const folders = [];
async function scratch() {
  const folder = await mkdtemp(join(tmpdir(), 'kit-release-'));
  folders.push(folder);
  return folder;
}
afterEach(async () => {
  await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

describe('prepareOutput', () => {
  it('refuses an empty value, the file system root, the repository root, the home folder and folders above them', async () => {
    const home = await scratch();
    for (const out of ['', '  ', parse(root).root, root, resolve(root, '..'), home, resolve(home, '..')]) {
      await expect(prepareOutput(out, { root, home }), JSON.stringify(out)).rejects.toThrow(/--out/);
    }
  });

  it('refuses a folder holding files a preflight did not write, and deletes nothing in it', async () => {
    const out = await scratch();
    await writeFile(join(out, 'notes.txt'), 'keep');
    await writeFile(join(out, 'SHA256SUMS'), 'old');
    await expect(prepareOutput(out, { root, home: tmpdir() + '-elsewhere' })).rejects.toThrow(/notes\.txt/);
    expect((await readdir(out)).sort()).toEqual(['SHA256SUMS', 'notes.txt']);
  });

  it('refuses a folder holding a subfolder', async () => {
    const out = await scratch();
    await mkdir(join(out, 'nested'));
    await expect(prepareOutput(out, { root, home: tmpdir() + '-elsewhere' })).rejects.toThrow(/nested/);
  });

  it('creates a new folder and clears only a previous preflight files', async () => {
    const parent = await scratch();
    expect(await prepareOutput(join(parent, 'new', 'release'), { root, home: tmpdir() + '-elsewhere' })).toBe(join(parent, 'new', 'release'));
    const out = await scratch();
    for (const file of ['tasselli-sveltekit-bff-0.1.0.tgz', 'SHA256SUMS', 'release.json']) await writeFile(join(out, file), 'old');
    await prepareOutput(out, { root, home: tmpdir() + '-elsewhere' });
    expect(await readdir(out)).toEqual([]);
  });
});

describe('the release set', () => {
  it('is exactly the five packages of this repository', () => {
    expect(manifests.map((manifest) => manifest.name).sort()).toEqual([...expectedPackages].sort());
    expect(checkManifests(manifests)).toEqual([]);
  });

  it('refuses a set without one of the five, with a package outside them, or with one twice', () => {
    expect(checkManifests(manifests.filter((manifest) => manifest.name !== '@tasselli/sveltekit-tools'))).toContain('the release lacks @tasselli/sveltekit-tools');
    const extra = { ...manifests[0], name: '@tasselli/sveltekit-extra', repository: { ...manifests[0].repository, directory: 'packages/tasselli-sveltekit-extra' } };
    expect(checkManifests([...manifests, extra])).toContain('the release holds packages outside the expected set: @tasselli/sveltekit-extra');
    expect(checkManifests([...manifests, manifests[0]])).toContain('the release holds a package twice');
  });
});

describe('release-publish', () => {
  // Writes one tarball per manifest (only package/package.json inside) and their SHA256SUMS, as the verify job does.
  async function artifact(set) {
    const dir = await scratch();
    for (const manifest of set) {
      const staging = await scratch();
      await mkdir(join(staging, 'package'));
      await writeFile(join(staging, 'package', 'package.json'), JSON.stringify(manifest));
      execFileSync('tar', ['-czf', join(dir, `${manifest.name.slice(1).replace('/', '-')}-${manifest.version}.tgz`), '-C', staging, 'package']);
    }
    const files = (await readdir(dir)).sort();
    const sums = await Promise.all(files.map(async (file) => `${createHash('sha256').update(await readFile(join(dir, file))).digest('hex')}  ${file}\n`));
    await writeFile(join(dir, 'SHA256SUMS'), sums.join(''));
    return dir;
  }
  const publish = (dir, env = process.env) =>
    spawnSync(process.execPath, [join(root, 'scripts', 'release-publish.mjs'), '--tag', `v${manifests[0].version}`, '--dir', dir, '--dry-run'], { encoding: 'utf8', env });

  it('refuses an artifact with four of the five packages before publishing anything', async () => {
    const result = publish(await artifact(manifests.filter((manifest) => manifest.name !== '@tasselli/sveltekit-tools')));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the release lacks @tasselli/sveltekit-tools');
    expect(result.stdout).not.toContain('publishing');
  });

  it('refuses an artifact with a package outside the five', async () => {
    const extra = { ...manifests[0], name: '@tasselli/sveltekit-extra', repository: { ...manifests[0].repository, directory: 'packages/tasselli-sveltekit-extra' } };
    const result = publish(await artifact([...manifests, extra]));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('outside the expected set: @tasselli/sveltekit-extra');
    expect(result.stdout).not.toContain('publishing');
  });

  it('refuses an npm older than 11.5.1 for a valid artifact, before publishing anything', async () => {
    const bin = await scratch();
    await writeFile(join(bin, 'npm'), '#!/bin/sh\necho 10.9.2\n', { mode: 0o755 });
    const result = publish(await artifact(manifests), { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm 10.9.2 is older than 11.5.1');
    expect(result.stdout).not.toContain('publishing');
  });
});
