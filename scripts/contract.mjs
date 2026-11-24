// Runs the contract test: builds the Foundation host in contract/foundation-host, starts it on a free loopback port
// with a fresh SQLite database, runs contract/*.contract.test.ts against it and stops it. Foundation packages come
// from GitHub Packages (contract/foundation-host/nuget.config); FOUNDATION_FEED names a local folder of .nupkg files
// instead, restored into the host's obj/ so they never mix with the global NuGet cache.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const host = join(root, 'contract', 'foundation-host');
const env = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' };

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
if (process.env.FOUNDATION_FEED) {
  const feed = resolve(process.env.FOUNDATION_FEED);
  configFile = join(host, 'obj', 'nuget.local.config');
  mkdirSync(join(host, 'obj'), { recursive: true });
  writeFileSync(
    configFile,
    `<?xml version="1.0" encoding="utf-8"?>
<configuration>
  <packageSources><clear /><add key="fabricators" value="${feed}" /><add key="nuget" value="https://api.nuget.org/v3/index.json" /></packageSources>
  <packageSourceMapping>
    <packageSource key="fabricators"><package pattern="Fabricators.*" /></packageSource>
    <packageSource key="nuget"><package pattern="*" /></packageSource>
  </packageSourceMapping>
</configuration>
`,
  );
  env.NUGET_PACKAGES = join(host, 'obj', 'packages');
}

run(
  'dotnet',
  ['restore', '--configfile', configFile],
  'restoring the Foundation packages failed. The feed https://nuget.pkg.github.com/fabricatorsltd/index.json needs a ' +
    'credential with read:packages; locally, set FOUNDATION_FEED to a folder of Foundation .nupkg files.',
);
run('dotnet', ['build', '--no-restore', '-c', 'Release', '-nologo', '-v', 'quiet'], 'building the Foundation host failed.');

const work = mkdtempSync(join(tmpdir(), 'tasselli-contract-'));
const settings = {
  CONTRACT_PUBLIC_ORIGIN: 'https://app.contract.test',
  CONTRACT_BFF_SECRET: randomBytes(32).toString('base64url'),
  CONTRACT_DATABASE: join(work, 'foundation.db'),
  CONTRACT_LOGIN: 'person@contract.test',
  CONTRACT_PASSWORD: randomBytes(18).toString('base64url'),
};

const log = [];
const server = spawn('dotnet', [join(host, 'bin', 'Release', 'net10.0', 'FoundationHost.dll')], {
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
  const timer = setTimeout(() => reject(new Error('the Foundation host did not start within 60 seconds')), 60_000);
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
  server.on('exit', (code) => reject(new Error(`the Foundation host exited with ${code}`)));
}).catch((error) => {
  console.error(log.join(''));
  fail(error.message);
});

const vitest = spawnSync(
  process.execPath,
  [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--config', join(root, 'contract', 'vitest.config.ts')],
  { cwd: root, env: { ...process.env, ...settings, CONTRACT_BACKEND: backend }, stdio: 'inherit' },
);
if (vitest.status !== 0) {
  console.error('contract: the contract test failed; Foundation host log:');
  console.error(log.join(''));
  process.exitCode = 1;
}
stop();
