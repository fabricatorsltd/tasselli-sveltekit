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

test('a child process killed with SIGINT leaves no lock behind', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-instance-'));
  const module = new URL('./instance.ts', import.meta.url).href;
  // Node strips TypeScript by default from 22.18; 22.17 needs the flag.
  const [major, minor] = process.versions.node.split('.').map(Number) as [number, number];
  const strip = major === 22 && minor < 18 ? ['--experimental-strip-types'] : [];
  const child = spawn(process.execPath, [...strip, '--input-type=module', '-e', `const { acquireInstance } = await import(${JSON.stringify(module)}); await acquireInstance(${JSON.stringify(directory)}); console.log('locked'); setInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
  child.kill('SIGINT');
  const [code, signal] = (await once(child, 'exit')) as [number | null, string | null];
  assert.strictEqual(signal, 'SIGINT', 'the process still ends by the signal');
  assert.strictEqual(code, null);
  const left = await readFile(join(directory, 'instance.lock'), 'utf8').then(() => true, () => false);
  assert.isFalse(left, 'the lock file is gone');
});
