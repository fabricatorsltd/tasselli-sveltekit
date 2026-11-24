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
