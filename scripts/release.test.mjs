import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, parse, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkManifests, distTag, expectedPackages, prepareOutput, publishWithRetry, registryState, tarballPattern } from './release-lib.mjs';

const root = resolve(import.meta.dirname, '..');
const manifests = await Promise.all(
  (await readdir(join(root, 'packages'))).sort().map(async (name) => JSON.parse(await readFile(join(root, 'packages', name, 'package.json'), 'utf8'))),
);

// The tests that run a script start many processes (tar, node, bash, jq, git), one of them about thirty: a loaded machine
// takes longer than the default 5 seconds.
const processes = { timeout: 30_000 };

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
  it('is exactly the packages of this repository', () => {
    expect(manifests.map((manifest) => manifest.name).sort()).toEqual([...expectedPackages].sort());
    expect(checkManifests(manifests)).toEqual([]);
  });

  it('refuses a set without one of the packages, with a package outside them, or with one twice', () => {
    expect(checkManifests(manifests.filter((manifest) => manifest.name !== '@tasselli/sveltekit-tools'))).toContain('the release lacks @tasselli/sveltekit-tools');
    const extra = { ...manifests[0], name: '@tasselli/sveltekit-extra', repository: { ...manifests[0].repository, directory: 'packages/tasselli-sveltekit-extra' } };
    expect(checkManifests([...manifests, extra])).toContain('the release holds packages outside the expected set: @tasselli/sveltekit-extra');
    expect(checkManifests([...manifests, manifests[0]])).toContain('the release holds a package twice');
  });

  it('refuses a SvelteKit package whose Tasselli ranges are not those of the package with the code', () => {
    const changed = manifests.map((manifest) => (manifest.name === '@tasselli/sveltekit-presentation' ? { ...manifest, fabricators: { ...manifest.fabricators, tasselli: { presentation: '>=0.1.0' } } } : manifest));
    expect(checkManifests(changed)).toEqual(['@tasselli/sveltekit-presentation: fabricators.tasselli differs from that of @tasselli/presentation']);
  });

  it('compares each SvelteKit package with the one it takes its code from', () => {
    const pairs = { bff: 'bff', presentation: 'presentation', seo: 'seo', ui: 'ui-core' };
    for (const [name, code] of Object.entries(pairs)) {
      const changed = manifests.map((manifest) => (manifest.name === `@tasselli/sveltekit-${name}` ? { ...manifest, fabricators: { ...manifest.fabricators, tasselli: { other: '>=0.1.0' } } } : manifest));
      expect(checkManifests(changed)).toEqual([`@tasselli/sveltekit-${name}: fabricators.tasselli differs from that of @tasselli/${code}`]);
    }
  });

  it('knows the tarballs of its packages by name, with and without a second word', () => {
    for (const name of expectedPackages) expect(`${name.slice(1).replace('/', '-')}-0.10.0-rc.1.tgz`).toMatch(tarballPattern);
    for (const file of ['tasselli-bff.tgz', 'other-bff-0.10.0.tgz', 'tasselli-bff-0.10.0.tgz.sig', '../tasselli-bff-0.10.0.tgz']) expect(file).not.toMatch(tarballPattern);
  });
});

describe('release-publish', processes, () => {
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

  it('refuses an artifact without one of the packages before publishing anything', async () => {
    const result = publish(await artifact(manifests.filter((manifest) => manifest.name !== '@tasselli/sveltekit-tools')));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('the release lacks @tasselli/sveltekit-tools');
    expect(result.stdout).not.toContain('publishing');
  });

  it('refuses an artifact with a package outside the release', async () => {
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

describe('distTag', () => {
  it.each([
    ['0.9.1', undefined, 'latest'],
    ['0.9.1', '0.9.0', 'latest'],
    ['0.9.1', '0.9.1', 'latest'],
    ['0.9.2', '0.10.0', 'release-0.9'],
    ['1.2.10', '1.10.0', 'release-1.2'],
    ['0.10.0-rc.1', '0.9.1', 'next'],
    ['0.9.2-rc.1', '0.10.0', 'next'],
  ])('sends %s to its tag when latest is %s', (version, latest, tag) => {
    expect(distTag(version, latest)).toBe(tag);
  });

  it('reads latest from the registry', async () => {
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ 'dist-tags': { latest: '0.10.0' }, versions: { '0.9.1': { name: 'x' } } }));
    try {
      expect(await registryState('@tasselli/sveltekit-ui', '0.9.1')).toEqual({ published: { name: 'x' }, tag: 'release-0.9' });
      expect(await registryState('@tasselli/sveltekit-ui', '0.11.0')).toEqual({ published: undefined, tag: 'latest' });
    } finally {
      fetched.mockRestore();
    }
  });
});

describe('publishWithRetry', () => {
  const tlog = { status: 1, stderr: 'npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (500) unexpected result from transparency log\n' };
  // Answers each result in turn, the last one for good, and records the waits.
  const run = async (...results) => {
    const waits = [];
    let calls = 0;
    const publish = async () => results[Math.min(calls++, results.length - 1)];
    const error = await publishWithRetry(publish, { wait: async (seconds) => void waits.push(seconds), log: () => {} }).catch((failure) => failure);
    return { calls, waits, error };
  };

  it('tries again when the Sigstore log answers 500', async () => {
    expect(await run(tlog, tlog, { status: 0, stderr: '' })).toEqual({ calls: 3, waits: [30, 60], error: undefined });
  });

  it('gives up after the last delay', async () => {
    const { calls, waits, error } = await run(tlog);
    expect({ calls, waits }).toEqual({ calls: 5, waits: [30, 60, 120, 240] });
    expect(error.message).toContain('after 5 attempt(s)');
  });

  it.each([
    { status: 1, stderr: 'npm error code E403\nnpm error 403 Forbidden\n' },
    { status: 1, stderr: 'npm error code TLOG_CREATE_ENTRY_ERROR\nnpm error error creating tlog entry - (400) bad request\n' },
    { status: null, stderr: '' },
  ])('does not try again on another failure: $stderr', async (failure) => {
    const { calls, error } = await run(failure);
    expect(calls).toBe(1);
    expect(error).toBeInstanceOf(Error);
  });
});

describe('the publish gate', processes, () => {
  const workflow = readFileSync(join(root, '.github', 'workflows', 'publish.yaml'), 'utf8');
  // The run block of a step, as the runner gets it.
  const block = (step) => {
    const lines = workflow.split('\n');
    const start = lines.findIndex((line) => line.trim().replace(/^- /, '') === `name: ${step}`);
    const run = lines.findIndex((line, index) => index > start && line.trim() === 'run: |');
    const indent = lines[run].search(/\S/);
    const body = [];
    for (const line of lines.slice(run + 1)) {
      if (line.trim() && line.search(/\S/) <= indent) break;
      body.push(line);
    }
    const depth = Math.min(...body.filter((line) => line.trim()).map((line) => line.search(/\S/)));
    return start < 0 ? '' : body.map((line) => line.slice(depth)).join('\n');
  };
  const script = block('Check the npmjs-push environment and the v* tag ruleset');
  const repository = 'fabricatorsltd/tasselli-sveltekit';
  const reviewed = { protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }], deployment_branch_policy: { protected_branches: false, custom_branch_policies: true } };
  const settings = (environment = 'npmjs-push', overrides = {}) => ({
    [`repos/${repository}/environments/${environment}`]: reviewed,
    [`repos/${repository}/environments/${environment}/deployment-branch-policies`]: { branch_policies: [{ name: 'v*', type: 'tag' }] },
    [`repos/${repository}/rulesets?includes_parents=true`]: [{ id: 1, target: 'branch', enforcement: 'active' }, { id: 2, target: 'tag', enforcement: 'active' }],
    [`repos/${repository}/rulesets/2`]: { conditions: { ref_name: { include: ['refs/tags/v*'] } }, rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }] },
    ...overrides,
  });
  // A gh that answers only the API paths in FAKE_GH; any other path fails, as a 404 does. Written once: macOS checks an
  // executable the first time it runs, which takes longer than the rest of the step.
  let bin;
  beforeAll(async () => {
    bin = await mkdtemp(join(tmpdir(), 'kit-release-gh-'));
    const gh = [
      `#!${process.execPath}`,
      "const { execFileSync } = require('node:child_process');",
      'const args = process.argv.slice(2);',
      "const path = args.find((arg) => arg.startsWith('repos/'));",
      'const rest = args;',
      'const responses = JSON.parse(process.env.FAKE_GH);',
      "if (!(path in responses)) { console.error('gh: Not Found (HTTP 404)'); process.exit(1); }",
      'const body = JSON.stringify(responses[path]);',
      "const jq = rest.indexOf('--jq');",
      "process.stdout.write(jq < 0 ? body : execFileSync('jq', ['-r', rest[jq + 1]], { input: body }));",
    ].join('\n');
    await writeFile(join(bin, 'gh'), gh, { mode: 0o755 });
  });
  afterAll(() => rm(bin, { recursive: true, force: true }));
  // Runs the step with that gh and the real jq.
  async function gate(responses, { run = script, cwd, env = {} } = {}) {
    return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', run], {
      encoding: 'utf8',
      cwd,
      env: { PATH: `${bin}${delimiter}${process.env.PATH}`, REPOSITORY: repository, FAKE_GH: JSON.stringify(responses), ...env },
    });
  }
  const hasJq = spawnSync('jq', ['--version']).status === 0;

  it('deploys the publish job to the npmjs-push environment the gate reads, and names no other environment', () => {
    expect(workflow.match(/^\s*environment:\s*(\S+)\s*$/gm)?.map((line) => line.trim())).toEqual(['environment: npmjs-push']);
    expect(script).toContain('repos/$REPOSITORY/environments/npmjs-push"');
    expect(script).toContain('repos/$REPOSITORY/environments/npmjs-push/deployment-branch-policies"');
    expect([...workflow.matchAll(/environments\/([\w-]+)/g)].map((match) => match[1])).toEqual(['npmjs-push', 'npmjs-push']);
  });

  it('publishes the tarballs of the job that runs no install script, once the tested build has the same bytes', () => {
    const jobs = new Map(workflow.slice(workflow.indexOf('\njobs:\n') + 7).split(/^  (?=[a-z-]+:\n)/m).slice(1).map((job) => [job.slice(0, job.indexOf(':')), job]));
    expect(jobs.get('pack')).toContain('npm ci --ignore-scripts\n');
    expect(jobs.get('pack')).not.toMatch(/npm (test|run (?!build))/);
    expect(jobs.get('verify')).toContain('diff "$RUNNER_TEMP/tested/SHA256SUMS" "$RUNNER_TEMP/release/SHA256SUMS"');
    for (const job of ['verify', 'publish']) expect(jobs.get(job)).toContain('artifact-ids: ${{ needs.pack.outputs.artifact_id }}');
    expect(jobs.get('publish')).toContain('needs: [gate, pack, verify, supply-chain]');
    const versions = ['pack', 'verify'].map((job) => jobs.get(job).match(/node-version: '(\d+\.\d+\.\d+)'/)?.[1]);
    expect(versions[0]).toBeTruthy();
    expect(versions[1]).toBe(versions[0]);
    // Every action is pinned by commit, in all the workflows.
    for (const file of readdirSync(join(root, '.github', 'workflows'))) {
      for (const [line] of readFileSync(join(root, '.github', 'workflows', file), 'utf8').matchAll(/uses: .*/g)) expect(line, file).toMatch(/@[0-9a-f]{40} # v/);
    }
  });

  it.skipIf(!hasJq)('passes with the npmjs-push environment reviewed, v* tags only and an active v* tag ruleset', async () => {
    const result = await gate(settings());
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.skipIf(!hasJq)('refuses when only the former npm environment exists', async () => {
    const result = await gate(settings('npm'));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Create the npmjs-push environment');
  });

  it.skipIf(!hasJq)('refuses the environment without required reviewers or without custom deployment rules', async () => {
    const path = `repos/${repository}/environments/npmjs-push`;
    for (const environment of [{ ...reviewed, protection_rules: [] }, { ...reviewed, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }]) {
      const result = await gate(settings('npmjs-push', { [path]: environment }));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('needs required reviewers and custom deployment rules');
    }
  });

  it.skipIf(!hasJq)('refuses a deployment rule for a branch or for a tag pattern other than v*', async () => {
    const path = `repos/${repository}/environments/npmjs-push/deployment-branch-policies`;
    for (const policies of [[], [{ name: 'v*', type: 'tag' }, { name: 'main', type: 'branch' }], [{ name: '*', type: 'tag' }]]) {
      const result = await gate(settings('npmjs-push', { [path]: { branch_policies: policies } }));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Only the tag pattern v* may deploy');
    }
  });

  it.skipIf(!hasJq)('refuses without an active tag ruleset on v* that restricts creation, update and deletion', async () => {
    const rulesets = `repos/${repository}/rulesets?includes_parents=true`;
    const ruleset = `repos/${repository}/rulesets/2`;
    for (const overrides of [
      { [rulesets]: [{ id: 1, target: 'branch', enforcement: 'active' }] },
      { [rulesets]: [{ id: 2, target: 'tag', enforcement: 'evaluate' }] },
      { [ruleset]: { conditions: { ref_name: { include: ['refs/tags/release-*'] } }, rules: [{ type: 'creation' }, { type: 'update' }, { type: 'deletion' }] } },
      { [ruleset]: { conditions: { ref_name: { include: ['refs/tags/v*'] } }, rules: [{ type: 'creation' }, { type: 'update' }] } },
    ]) {
      const result = await gate(settings('npmjs-push', overrides));
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Add an active tag ruleset on refs/tags/v*');
    }
  });

  it.skipIf(!hasJq)('accepts a commit on main or on the release branch of its version, with a green ci run there', async () => {
    const cwd = await scratch();
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-q');
    const commit = (text) => (git('commit', '-q', '--allow-empty', '-m', text), git('rev-parse', 'HEAD'));
    const base = commit('base');
    const main = commit('main');
    git('update-ref', 'refs/remotes/origin/main', main);
    git('checkout', '-q', '--detach', base);
    const patch = commit('patch');
    git('update-ref', 'refs/remotes/origin/release/0.9', patch);
    const run = block('Check the tag, the branch of its commit and the ci run of that commit');
    const check = async (tag, sha, ran, conclusion = 'success') => {
      const output = join(cwd, 'output');
      await writeFile(output, '');
      const runs = { workflow_runs: [{ head_sha: sha, head_branch: ran, event: 'push', path: '.github/workflows/ci.yml', head_repository: { full_name: repository }, run_number: 1, status: 'completed', conclusion }] };
      const env = { REF_TYPE: 'tag', REF_NAME: tag, RELEASE_SHA: sha, GITHUB_OUTPUT: output };
      const result = await gate({ [`repos/${repository}/actions/workflows/ci.yml/runs`]: runs }, { run, cwd, env });
      return result.status === 0 ? (await readFile(output, 'utf8')).match(/^branch=(.*)$/m)[1] : result.stdout;
    };
    expect(await check('v0.10.0', main, 'main')).toBe('main');
    expect(await check('v0.9.1', patch, 'release/0.9')).toBe('release/0.9');
    expect(await check('v0.10.0', patch, 'release/0.9')).toContain('must be on main or on release/0.10');
    expect(await check('v0.9.1', patch, 'main')).toContain('on release/0.9 has not passed');
    expect(await check('v0.9.1', patch, 'release/0.9', 'failure')).toContain('on release/0.9 has not passed');
  });

  it.skipIf(!hasJq)('refuses a release branch without an active ruleset that closes release/*', async () => {
    const run = block('Check the release branch ruleset');
    const closed = { conditions: { ref_name: { include: ['refs/heads/release/*'], exclude: [] } }, rules: ['creation', 'update', 'deletion', 'non_fast_forward'].map((type) => ({ type })) };
    const check = (ruleset, enforcement = 'active') =>
      gate({ [`repos/${repository}/rulesets?includes_parents=true`]: [{ id: 3, target: 'branch', enforcement }], [`repos/${repository}/rulesets/3`]: ruleset }, { run });
    expect((await check(closed)).status).toBe(0);
    for (const result of [
      await check(closed, 'evaluate'),
      await check({ ...closed, rules: closed.rules.slice(1) }),
      await check({ ...closed, conditions: { ref_name: { include: ['~DEFAULT_BRANCH'] } } }),
      await check({ ...closed, conditions: { ref_name: { include: ['refs/heads/release/*'], exclude: ['refs/heads/release/0.9'] } } }),
    ]) {
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Add an active branch ruleset on refs/heads/release/*');
    }
  });
});
