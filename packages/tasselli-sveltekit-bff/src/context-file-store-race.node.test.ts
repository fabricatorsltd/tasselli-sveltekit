import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test, vi } from 'vitest';
import { fileContextStore } from './context-file-store.ts';

// Node only. The answer of the first `stat` of a record, which the walk asks for, is held until the test lets it go.
const held = vi.hoisted(() => ({ asked: () => {}, release: undefined as Promise<void> | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  const stat = async (path: string) => {
    const found = await real.stat(path);
    const release = held.release;
    if (release && path.endsWith('.sealed')) {
      held.release = undefined;
      held.asked();
      await release;
    }
    return found;
  };
  return { ...real, stat };
});

test('the walk leaves a record that was written while it looked at the date of the old one', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  try {
    const id = 'r'.repeat(43);
    const path = join(directory, `${createHash('sha256').update(id).digest('hex')}.sealed`);
    await writeFile(path, 'old');
    const old = new Date(Date.now() - 3_600_000);
    await utimes(path, old, old);
    let release!: () => void;
    held.release = new Promise((resolve) => (release = resolve));
    const asked = new Promise<void>((resolve) => (held.asked = resolve));
    const store = fileContextStore({ directory, pruneAfterMs: 60_000 });
    assert.isNull(await store.read(id));
    await asked;
    assert.strictEqual(await store.write(id, new Uint8Array([2]), null), 1);
    release();
    // Closing waits for the walk.
    await store.close();
    const next = fileContextStore({ directory, pruneAfterMs: 60_000 });
    assert.deepEqual((await next.read(id))?.sealed, new Uint8Array([2]));
    await next.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
