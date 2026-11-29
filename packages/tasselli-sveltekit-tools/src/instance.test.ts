/// <reference types="node" />
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, test } from 'vitest';
import { acquireInstance, InstanceLockError } from './instance.ts';

let directory: string | undefined;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

async function reason(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.instanceOf(error, InstanceLockError);
    return (error as InstanceLockError).reason;
  }
  assert.fail('expected the lock to be refused');
}

test('one owner at a time; release frees the directory', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const release = await acquireInstance(directory);
  assert.strictEqual(await readFile(join(directory, 'instance.lock'), 'utf8'), String(process.pid));
  assert.strictEqual(await reason(acquireInstance(directory)), 'held');
  await release();
  const again = await acquireInstance(directory, { name: 'dev.lock' });
  await again();
});

test('a stale lock is reported unless replacing it is allowed; an invalid one is reported', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  await writeFile(join(directory, 'instance.lock'), String(child.pid));
  assert.strictEqual(await reason(acquireInstance(directory)), 'stale');
  const release = await acquireInstance(directory, { replaceStale: true });
  assert.strictEqual(await readFile(join(directory, 'instance.lock'), 'utf8'), String(process.pid));
  await release();
  await writeFile(join(directory, 'instance.lock'), 'garbage');
  assert.strictEqual(await reason(acquireInstance(directory)), 'invalid');
});

test('the lock is released on SIGINT and SIGTERM unless turned off, and a second acquire in one process names it', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const before = process.listenerCount('SIGINT');
  const release = await acquireInstance(directory);
  assert.strictEqual(process.listenerCount('SIGINT'), before + 1);
  assert.strictEqual(process.listenerCount('SIGTERM') > 0, true);
  try {
    await acquireInstance(directory);
    assert.fail('must refuse');
  } catch (error) {
    assert.match(String(error), /This process already owns/);
  }
  await release();
  assert.strictEqual(process.listenerCount('SIGINT'), before);
  const quiet = await acquireInstance(directory, { releaseOnSignals: false });
  assert.strictEqual(process.listenerCount('SIGINT'), before);
  await quiet();
});

function lockScript(module: string, directory: string, before: string, after = '') {
  return `const { acquireInstance } = await import(${JSON.stringify(module)}); ${before} const release = await acquireInstance(${JSON.stringify(directory)}); ${after} console.log('locked'); setInterval(() => {}, 1000);`;
}

// POSIX signals only: on Windows child.kill(signal) ends the child at once without running any handler, so the
// child tests below cannot deliver a signal the lock code sees there.
const posixSignals = process.platform !== 'win32';

async function runChild(script: string, signal: NodeJS.Signals) {
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const strip = major === 22 && minor < 18 ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...strip, '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
  child.kill(signal);
  const [code, endedBy] = (await once(child, 'exit')) as [number | null, string | null];
  return { code, endedBy, output };
}

test.runIf(posixSignals)('a host that handles the signal keeps the lock until its own shutdown releases it', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const module = new URL('./instance.ts', import.meta.url).href;
  const lock = join(directory, 'instance.lock');
  // A once handler registered before the lock, as Vite registers its SIGTERM handler.
  const before = `const { existsSync } = await import('node:fs'); process.once('SIGTERM', () => { console.log(' held=' + existsSync(${JSON.stringify(lock)})); setTimeout(() => process.exit(3), 50); });`;
  const result = await runChild(lockScript(module, directory, before), 'SIGTERM');
  assert.strictEqual(result.code, 3, 'the host decided how the process ends');
  assert.include(result.output, 'held=true', 'the lock was still there during the host shutdown');
  const left = await readFile(lock, 'utf8').then(() => true, () => false);
  assert.isFalse(left, 'process.exit released it');
});

test.runIf(posixSignals)('after a host once handler took the first signal, a second one ends the process', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const module = new URL('./instance.ts', import.meta.url).href;
  // The host handler swallows the first signal and hangs; the second must still end the process.
  const before = "process.once('SIGINT', () => { console.log(' first'); setTimeout(() => process.kill(process.pid, 'SIGINT'), 20); });";
  const result = await runChild(lockScript(module, directory, before), 'SIGINT');
  assert.strictEqual(result.endedBy, 'SIGINT');
  assert.include(result.output, 'first');
});

test.runIf(posixSignals)('a child process killed with SIGINT that nothing else handles leaves no lock behind', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const module = new URL('./instance.ts', import.meta.url).href;
  const result = await runChild(lockScript(module, directory, ''), 'SIGINT');
  assert.strictEqual(result.endedBy, 'SIGINT', 'the process still ends by the signal');
  assert.strictEqual(result.code, null);
  const left = await readFile(join(directory, 'instance.lock'), 'utf8').then(() => true, () => false);
  assert.isFalse(left, 'the lock file is gone');
});
