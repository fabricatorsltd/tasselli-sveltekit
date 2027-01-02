// Runs the contract test: builds the Tasselli host in contract/tasselli-host, starts it on a free loopback port
// with a fresh SQLite database, runs contract/*.contract.test.ts against it and stops it. Tasselli packages come
// from nuget.org (contract/tasselli-host/nuget.config). TASSELLI_FEED names another source for Tasselli.* instead: a
// feed URL (a prerelease on GitHub Packages, with TASSELLI_FEED_TOKEN when it needs a credential) or a local folder of
// .nupkg files. Those are restored into the host's obj/ so they never mix with the global NuGet cache.
// TASSELLI_VERSION picks the Tasselli.* version the host references (0.32.0 by default; 0.33.0, 0.34.0, 0.35.0, 0.36.0, 0.37.0, 0.38.0, 0.39.1, 0.40.0 and 0.41.0 for the newer lines). TASSELLI_SOURCE names a local
// tasselli-dotnet checkout: its commit TASSELLI_SOURCE_REV (HEAD by default) is exported with git archive, packed as
// <TASSELLI_SOURCE_VERSION, default 0.32.0>-local.<commit> into the folder TASSELLI_FEED, and that version is used. From
// 0.30 the host also maps the email confirmation routes: after the other contract tests, the email confirmation tests
// run once per CONTRACT_EMAIL_MODE (numeric, alphanumeric, link and restricted), each against a fresh host.
// The tests read the version as CONTRACT_TASSELLI_VERSION and run the session list only from 0.30; the notification
// cases run from 0.32 (CONTRACT_NOTIFICATIONS), unless CONTRACT_SKIP_NOTIFICATIONS=1 leaves them out, and the provider
// reauthentication cases from 0.33. From 0.34 the host also registers conditional access with a zone over the test address
// (TasselliAccess), with the remembered factor in that zone and on any network (TasselliRememberedFactor), and action confirmation
// (TasselliActionConfirmation). CONTRACT_ACCESS=off leaves all three out of a 0.34 host (the MSBuild flags stay unset) and runs
// the contract tests as for a host without them, which proves the Kit behaves as 0.4.5 against a 0.34 host that never
// enabled them; the tests read the choice as CONTRACT_ACCESS (1 or empty). From 0.35 the host also registers document
// presence with its hub (TasselliPresence, Tasselli.Presence.AspNetCore), which the presence cases read as CONTRACT_PRESENCE.
// From 0.36 the host can turn on the fresh factor for account changes (TasselliAccountChange): after the other runs, the
// account change cases run once against a host of their own in FreshFactor mode (CONTRACT_ACCOUNT_CHANGE=1); every other
// run keeps the default Session mode. From 0.37 the host also registers outbound webhooks (TasselliWebhooks,
// Tasselli.Webhooks.*), which the webhook cases read as CONTRACT_WEBHOOKS, and maps search and usage memory
// (TasselliSearch, Tasselli.Search.AspNetCore), which the search cases read as CONTRACT_SEARCH. From 0.38 the host can turn
// on webhook delivery control (TasselliWebhookControl): last of all, the webhook control cases run once against a host of
// their own that verifies endpoints. Its deliveries go to a server of the test on this machine's own network address
// (CONTRACT_WEBHOOK_CONTROL), since Tasselli never sends to loopback; every other run keeps the options off. From 0.39 the
// device key approval cases run once against a host of their own that registers it (TasselliDeviceKeyApproval,
// CONTRACT_DEVICE_KEY_APPROVAL=1), and so do the cases of the access policy on every request (TasselliEveryRequest,
// CONTRACT_EVERY_REQUEST=1), which CONTRACT_ACCESS=off leaves out. From 0.40 the host also maps the test of a runtime
// provider (TasselliProviderTest), which its cases read as CONTRACT_PROVIDER_TEST, and registers two runtime providers with
// an own return address (TasselliOwnCallback), which their cases read as CONTRACT_OWN_CALLBACK. The same host
// maps the management of workflows (TasselliWorkflows, Tasselli.Workflows.*), which the workflow cases read as CONTRACT_WORKFLOWS.
// From 0.41 its inbox also removes a notification and has a type that allows push (TasselliNotificationPush), which their case
// reads as CONTRACT_NOTIFICATION_PUSH.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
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

function run(command, args, hint, cwd = host) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.error) fail(`${command} could not start (${result.error.message}). Install the .NET 10 SDK.`);
  if (result.status !== 0) fail(hint);
}

const typecheck = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'contract', 'tsconfig.json')], { cwd: root, stdio: 'inherit' });
if (typecheck.status !== 0) fail('the contract test does not type-check (it reads the built packages: run npm run build first).');

// A local tasselli-dotnet commit, packed into the TASSELLI_FEED folder. The checkout itself is never built in: the
// commit is exported first, so its bin/ and obj/ stay untouched.
if (process.env.TASSELLI_SOURCE) {
  const feedFolder = process.env.TASSELLI_FEED;
  if (!feedFolder || /^https?:\/\//i.test(feedFolder)) fail('TASSELLI_SOURCE needs TASSELLI_FEED, a local folder to pack into.');
  const source = resolve(process.env.TASSELLI_SOURCE);
  const revision = process.env.TASSELLI_SOURCE_REV || 'HEAD';
  const commit = spawnSync('git', ['-C', source, 'rev-parse', '--short=7', '--verify', `${revision}^{commit}`], { encoding: 'utf8' });
  if (commit.status !== 0) fail(`${revision} is not a commit of ${source}.`);
  const version = `${process.env.TASSELLI_SOURCE_VERSION || '0.32.0'}-local.${commit.stdout.trim()}`;
  if (!/^\d+\.\d+\.\d+-local\.[0-9a-f]{7}$/.test(version)) fail(`${version} is not a version to pack.`);
  const exported = mkdtempSync(join(tmpdir(), 'tasselli-source-'));
  try {
    run('git', ['-C', source, 'archive', '--format=tar', '-o', join(exported, 'source.tar'), revision], `exporting ${revision} of ${source} failed.`);
    run('tar', ['-xf', 'source.tar'], 'unpacking the exported source failed.', exported);
    const solution = readdirSync(exported).find((name) => /\.slnx?$/.test(name));
    if (!solution) fail(`${source} has no solution file at its root.`);
    mkdirSync(resolve(feedFolder), { recursive: true });
    run('dotnet', ['pack', solution, '-c', 'Release', `-p:Version=${version}`, '-p:RestoreLockedMode=true', '-o', resolve(feedFolder), '-nologo', '-v', 'quiet'], `packing ${source} failed.`, exported);
  } finally {
    rmSync(exported, { recursive: true, force: true });
  }
  console.log(`contract: packed ${source} at ${revision} as ${version} into ${resolve(feedFolder)}`);
  process.env.TASSELLI_VERSION = version;
}

const tasselliVersion = process.env.TASSELLI_VERSION || '0.32.0';
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tasselliVersion)) fail(`TASSELLI_VERSION ${tasselliVersion} is not a package version.`);
const [major, minor] = tasselliVersion.split(/[.-]/).map(Number);
const emailCodes = major > 0 || minor >= 30;
// The realtime test hub needs Tasselli.Realtime.SignalR as 0.32 ships it.
const realtime = major > 0 || minor >= 32;
// Tasselli's own provider reauthentication routes (AddTasselliIdentityOidcReauthentication) exist from 0.33.
const providerReauthentication = major > 0 || minor >= 33;
// Conditional access and action confirmation (AddTasselliAccess, AddTasselliActionConfirmation) exist from 0.34;
// CONTRACT_ACCESS=off runs a 0.34 host without them.
if (process.env.CONTRACT_ACCESS && process.env.CONTRACT_ACCESS !== 'off') fail('CONTRACT_ACCESS is off or unset.');
const access = (major > 0 || minor >= 34) && process.env.CONTRACT_ACCESS !== 'off';
// The notification inbox needs Tasselli.Notifications.AspNetCore, which every 0.32 build ships. A local feed folder
// without it at this version fails the run, unless CONTRACT_SKIP_NOTIFICATIONS=1 leaves the notification cases out on
// purpose (a 0.32 build from before the notification routes); the skip is printed.
const localFeed = process.env.TASSELLI_FEED && !/^https?:\/\//i.test(process.env.TASSELLI_FEED) ? resolve(process.env.TASSELLI_FEED) : undefined;
const skipNotifications = process.env.CONTRACT_SKIP_NOTIFICATIONS === '1';
const notificationPackage = `Tasselli.Notifications.AspNetCore.${tasselliVersion}.nupkg`;
if (realtime && !skipNotifications && localFeed && !existsSync(join(localFeed, notificationPackage))) {
  fail(`${localFeed} holds no ${notificationPackage}; set CONTRACT_SKIP_NOTIFICATIONS=1 to run without the notification cases.`);
}
const notifications = realtime && !skipNotifications;
// Document presence (Tasselli.Presence.AspNetCore) exists from 0.35; a local feed folder without its package at this
// version fails the run instead of dropping the presence cases without a word.
const presence = major > 0 || minor >= 35;
// The fresh factor for account changes (TasselliAccountChangeOptions) exists from 0.36.
const accountChange = major > 0 || minor >= 36;
// The QR approval with the device key (AddTasselliDeviceKeyApprovals) exists from 0.39.
const deviceKeyApproval = major > 0 || minor >= 39;
// The access policy on every request (TasselliAccessOptions.EvaluateEveryRequest) exists from 0.39.
const everyRequest = access && (major > 0 || minor >= 39);
// The test of a runtime provider (ExternalLoginBridge.BeginTestAsync) exists from 0.40.
const providerTest = major > 0 || minor >= 40;
// The own return address of a runtime provider (ExternalProviderDefinition.UseOwnCallback) exists from 0.40.
const ownCallback = major > 0 || minor >= 40;
if (presence && localFeed && !existsSync(join(localFeed, `Tasselli.Presence.AspNetCore.${tasselliVersion}.nupkg`))) {
  fail(`${localFeed} holds no Tasselli.Presence.AspNetCore.${tasselliVersion}.nupkg, which a Tasselli 0.35 host needs.`);
}
// Outbound webhooks (Tasselli.Webhooks.*) exist from 0.37; a local feed folder without their package at this version
// fails the run instead of dropping the webhook cases without a word.
const webhooks = major > 0 || minor >= 37;
if (webhooks && localFeed && !existsSync(join(localFeed, `Tasselli.Webhooks.AspNetCore.${tasselliVersion}.nupkg`))) {
  fail(`${localFeed} holds no Tasselli.Webhooks.AspNetCore.${tasselliVersion}.nupkg, which a Tasselli 0.37 host needs.`);
}
// Webhook delivery control (WebhookOptions.VerifyEndpoints, IWebhookDeliveryGate) exists from 0.38. Its run needs an address of
// this machine that is neither loopback nor link-local; without one the run fails instead of dropping the cases.
const webhookControl = major > 0 || minor >= 38;
const ownAddress = Object.values(networkInterfaces()).flat().find((item) => item?.family === 'IPv4' && !item.internal && !item.address.startsWith('169.254.'))?.address;
if (webhookControl && !ownAddress) fail('the webhook control cases need a network address of this machine, and it has only loopback.');
// Search and usage memory (Tasselli.Search.AspNetCore) exist from 0.37; a local feed folder without the package at this
// version fails the run instead of dropping the search cases without a word.
const search = major > 0 || minor >= 37;
if (search && localFeed && !existsSync(join(localFeed, `Tasselli.Search.AspNetCore.${tasselliVersion}.nupkg`))) {
  fail(`${localFeed} holds no Tasselli.Search.AspNetCore.${tasselliVersion}.nupkg, which a Tasselli 0.37 host needs.`);
}
// Workflows (Tasselli.Workflows.*) exist from 0.40; a local feed folder without their package at this version fails the run
// instead of dropping the workflow cases without a word.
const workflows = major > 0 || minor >= 40;
if (workflows && localFeed && !existsSync(join(localFeed, `Tasselli.Workflows.AspNetCore.${tasselliVersion}.nupkg`))) {
  fail(`${localFeed} holds no Tasselli.Workflows.AspNetCore.${tasselliVersion}.nupkg, which a Tasselli 0.40 host needs.`);
}
// The removal from the inbox and the push channel exist from 0.41.
const notificationPush = notifications && (major > 0 || minor >= 41);
if (realtime && skipNotifications) console.log('contract: CONTRACT_SKIP_NOTIFICATIONS=1: the notification cases are skipped');
const msbuild = [`-p:TasselliVersion=${tasselliVersion}`, ...(emailCodes ? ['-p:TasselliEmailCodes=true', '-p:TasselliRuntimeLogin=true'] : []), ...(realtime ? ['-p:TasselliRealtime=true'] : []), ...(notifications ? ['-p:TasselliNotifications=true'] : []), ...(providerReauthentication ? ['-p:TasselliProviderReauthentication=true'] : []), ...(presence ? ['-p:TasselliPresence=true'] : []), ...(webhooks ? ['-p:TasselliWebhooks=true'] : []), ...(webhookControl ? ['-p:TasselliWebhookControl=true'] : []), ...(search ? ['-p:TasselliSearch=true'] : []), ...(accountChange ? ['-p:TasselliAccountChange=true'] : []), ...(deviceKeyApproval ? ['-p:TasselliDeviceKeyApproval=true'] : []), ...(everyRequest ? ['-p:TasselliEveryRequest=true'] : []), ...(providerTest ? ['-p:TasselliProviderTest=true'] : []), ...(ownCallback ? ['-p:TasselliOwnCallback=true'] : []), ...(workflows ? ['-p:TasselliWorkflows=true'] : []), ...(notificationPush ? ['-p:TasselliNotificationPush=true'] : []), ...(access ? ['-p:TasselliAccess=true', '-p:TasselliActionConfirmation=true', '-p:TasselliRememberedFactor=true'] : [])];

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

run('dotnet', ['restore', '--configfile', configFile, ...msbuild], restoreHint);
if (configFile !== join(host, 'nuget.config')) rmSync(configFile, { force: true });
run('dotnet', ['build', '--no-restore', '-c', 'Release', '-nologo', '-v', 'quiet', ...msbuild], 'building the Tasselli host failed.');

// One fresh host per run: the email confirmation options are fixed when the host starts, and the other contract tests
// expect a host whose clock and login limits no earlier test moved.
const runs = [...(emailCodes ? [undefined, 'numeric', 'alphanumeric', 'link', 'restricted'] : [undefined]), ...(accountChange ? ['accountChange'] : []), ...(webhookControl ? ['webhookControl'] : []), ...(deviceKeyApproval ? ['deviceKeyApproval'] : []), ...(everyRequest ? ['everyRequest'] : [])];
for (const mode of runs) {
  console.log(`contract: Tasselli ${tasselliVersion}${access || (major === 0 && minor < 34) ? '' : ', access, action confirmation and the remembered factor off'}${mode === 'accountChange' ? ', account changes in FreshFactor mode' : mode === 'webhookControl' ? ', with webhook delivery control' : mode === 'deviceKeyApproval' ? ', with the device key approval' : mode === 'everyRequest' ? ', with the access policy on every request' : mode ? `, email confirmation mode ${mode}` : ''}${notifications && !mode ? ', with the notification inbox' : ''}${presence && !mode ? ', with document presence' : ''}${webhooks && !mode ? ', with outbound webhooks' : ''}${search && !mode ? ', with search and usage memory' : ''}`);
  if (!(await suite(mode))) {
    process.exitCode = 1;
    break;
  }
}

async function suite(mode) {
  const work = mkdtempSync(join(tmpdir(), 'tasselli-contract-'));
  const settings = {
    CONTRACT_PUBLIC_ORIGIN: 'https://app.contract.test',
    CONTRACT_BFF_SECRET: randomBytes(32).toString('base64url'),
    CONTRACT_DATABASE: join(work, 'tasselli.db'),
    CONTRACT_LOGIN: 'person@contract.test',
    CONTRACT_PASSWORD: randomBytes(18).toString('base64url'),
    ...(mode === 'accountChange' ? { CONTRACT_ACCOUNT_CHANGE: '1' } : mode === 'webhookControl' ? { CONTRACT_WEBHOOK_CONTROL: ownAddress } : mode === 'deviceKeyApproval' ? { CONTRACT_DEVICE_KEY_APPROVAL: '1' } : mode === 'everyRequest' ? { CONTRACT_EVERY_REQUEST: '1' } : mode ? { CONTRACT_EMAIL_MODE: mode } : {}),
  };

  const log = [];
  const server = spawn('dotnet', [join(host, 'bin', 'Release', 'net10.0', 'TasselliHost.dll')], {
    cwd: host,
    env: { ...env, ...settings, ASPNETCORE_URLS: 'http://127.0.0.1:0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // The host may still write its files while it shuts down: the folder goes once it exited, retried if a write races.
  const remove = () => rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  const stop = () => {
    if (server.exitCode === null) server.kill('SIGTERM');
    remove();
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

  // A run without a mode takes the other contract tests; a mode run only the email confirmation, account change, webhook control, device key approval or every request ones.
  const only = mode === 'accountChange' ? ['account-change.contract.test.ts'] : mode === 'webhookControl' ? ['webhook-control.contract.test.ts'] : mode === 'deviceKeyApproval' ? ['device-key-approval.contract.test.ts'] : mode === 'everyRequest' ? ['every-request.contract.test.ts'] : mode ? ['email-codes.contract.test.ts'] : [];
  const vitest = spawnSync(
    process.execPath,
    [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--config', join(root, 'contract', 'vitest.config.ts'), ...only],
    { cwd: root, env: { ...inherited, ...settings, CONTRACT_BACKEND: backend, CONTRACT_TASSELLI_VERSION: tasselliVersion, CONTRACT_NOTIFICATIONS: notifications ? '1' : '', CONTRACT_PRESENCE: presence ? '1' : '', CONTRACT_WEBHOOKS: webhooks ? '1' : '', CONTRACT_SEARCH: search ? '1' : '', CONTRACT_PROVIDER_TEST: providerTest ? '1' : '', CONTRACT_OWN_CALLBACK: ownCallback ? '1' : '', CONTRACT_WORKFLOWS: workflows ? '1' : '', CONTRACT_NOTIFICATION_PUSH: notificationPush ? '1' : '', CONTRACT_ACCESS: access ? '1' : '' }, stdio: 'inherit' },
  );
  const passed = vitest.status === 0;
  if (!passed) {
    console.error('contract: the contract test failed; Tasselli host log:');
    console.error(log.join(''));
  }
  await new Promise((done) => {
    if (server.exitCode !== null || server.signalCode !== null) return done();
    server.once('exit', done);
    server.kill('SIGTERM');
  });
  remove();
  process.removeListener('exit', stop);
  return passed;
}
