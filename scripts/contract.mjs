// Runs the contract test: builds the Tasselli host in contract/tasselli-host, starts it on a free loopback port
// with a fresh SQLite database, runs contract/*.contract.test.ts against it and stops it. Tasselli packages come
// from nuget.org (contract/tasselli-host/nuget.config). TASSELLI_FEED names another source for Tasselli.* instead: a
// feed URL (a prerelease on GitHub Packages, with TASSELLI_FEED_TOKEN when it needs a credential) or a local folder of
// .nupkg files. Those are restored into the host's obj/ so they never mix with the global NuGet cache.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const host = join(root, 'contract', 'tasselli-host');
// The feed token reaches only the generated config file: no child process gets it in its environment.
const { TASSELLI_FEED_TOKEN: feedToken, TASSELLI_FEED_USER: feedUser, ...inherited } = process.env;
const env = { ...inherited, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' };

function fail(message) {
  console.error(`contract: ${message}`);
  process.exit(1);
}

function run(command, args, hint) {
  const result = spawnSync(command, args, { cwd: host, env, stdio: 'inherit' });
  if (result.error) fail(`${command} could not start (${result.error.message}). Install the .NET 10 SDK.`);
  if (result.status !== 0) fail(hint);
}

const typecheck = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'contract', 'tsconfig.json')], { cwd: root, stdio: 'inherit' });
if (typecheck.status !== 0) fail('the contract test does not type-check (it reads the built packages: run npm run build first).');

let configFile = join(host, 'nuget.config');
let restoreHint = 'restoring the Tasselli packages from nuget.org failed.';
const nugetOrg = 'https://api.nuget.org/v3/index.json';
const feedSetting = process.env.TASSELLI_FEED;
// nuget.org named as the feed is the committed config: NuGet merges two sources of one URL, which breaks the mapping.
if (feedSetting && feedSetting.replace(/\/+$/, '').toLowerCase() !== nugetOrg) {
  const remote = /^https?:\/\//i.test(feedSetting);
  const feed = remote ? feedSetting : resolve(feedSetting);
  const xml = (value) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const token = feedToken;
  const credentials =
    remote && token
      ? `  <packageSourceCredentials><tasselli><add key="Username" value="${xml(feedUser || 'tasselli')}" /><add key="ClearTextPassword" value="${xml(token)}" /></tasselli></packageSourceCredentials>\n`
      : '';
  configFile = join(host, 'obj', 'nuget.local.config');
  mkdirSync(join(host, 'obj'), { recursive: true });
  // The generated config may hold the feed token: it is not kept past the restore, nor after a failed one.
  const generated = configFile;
  process.on('exit', () => rmSync(generated, { force: true }));
  // An interrupted run removes it too: 'exit' does not fire on a signal.
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130));
  writeFileSync(
    configFile,
    `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources><clear /><add key="tasselli" value="${xml(feed)}" /><add key="nuget" value="${nugetOrg}" /></packageSources>
${credentials}  <packageSourceMapping>
    <packageSource key="tasselli"><package pattern="Tasselli.*" /></packageSource>
    <packageSource key="nuget"><package pattern="*" /></packageSource>
  </packageSourceMapping>
</configuration>
`,
    { mode: 0o600 },
  );
  chmodSync(configFile, 0o600);
  env.NUGET_PACKAGES = join(host, 'obj', 'packages');
  restoreHint = remote
    ? `restoring the Tasselli packages from ${feed} failed; a private feed needs TASSELLI_FEED_TOKEN (GitHub Packages: a token with read:packages).`
    : `restoring the Tasselli packages from the folder ${feed} failed.`;
}

run('dotnet', ['restore', '--configfile', configFile], restoreHint);
if (configFile !== join(host, 'nuget.config')) rmSync(configFile, { force: true });
run('dotnet', ['build', '--no-restore', '-c', 'Release', '-nologo', '-v', 'quiet'], 'building the Tasselli host failed.');

const work = mkdtempSync(join(tmpdir(), 'tasselli-contract-'));
const settings = {
  CONTRACT_PUBLIC_ORIGIN: 'https://app.contract.test',
  CONTRACT_BFF_SECRET: randomBytes(32).toString('base64url'),
  CONTRACT_DATABASE: join(work, 'tasselli.db'),
  CONTRACT_LOGIN: 'person@contract.test',
  CONTRACT_PASSWORD: randomBytes(18).toString('base64url'),
};

const log = [];
const server = spawn('dotnet', [join(host, 'bin', 'Release', 'net10.0', 'TasselliHost.dll')], {
  cwd: host,
  env: { ...env, ...settings, ASPNETCORE_URLS: 'http://127.0.0.1:0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const stop = () => {
  if (server.exitCode === null) server.kill('SIGTERM');
  rmSync(work, { recursive: true, force: true });
};
process.on('exit', stop);

const backend = await new Promise((done, reject) => {
  const timer = setTimeout(() => reject(new Error('the Tasselli host did not start within 60 seconds')), 60_000);
  const read = (chunk) => {
    const text = chunk.toString();
    log.push(text);
    const match = /Now listening on: (http:\/\/127\.0\.0\.1:\d+)/.exec(text);
    if (match) {
      clearTimeout(timer);
      done(match[1]);
    }
  };
  server.stdout.on('data', read);
  server.stderr.on('data', read);
  server.on('exit', (code) => reject(new Error(`the Tasselli host exited with ${code}`)));
}).catch((error) => {
  console.error(log.join(''));
  fail(error.message);
});

const vitest = spawnSync(
  process.execPath,
  [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--config', join(root, 'contract', 'vitest.config.ts')],
  { cwd: root, env: { ...inherited, ...settings, CONTRACT_BACKEND: backend }, stdio: 'inherit' },
);
if (vitest.status !== 0) {
  console.error('contract: the contract test failed; Tasselli host log:');
  console.error(log.join(''));
  process.exitCode = 1;
}
stop();
