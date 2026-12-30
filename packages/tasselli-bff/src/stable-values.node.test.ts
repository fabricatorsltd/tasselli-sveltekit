import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test } from 'vitest';
import { fileContextStore } from './context-file-store.ts';

test('the file store keeps its record and lock file names, and shares its directories under the same global key', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-names-'));
  const store = fileContextStore({ directory });
  try {
    await store.write('browser-1', new Uint8Array([1]), null);
    assert.sameMembers(await readdir(directory), ['5e26d7146bd0f49c8b40a10b95dcdd2d5da9df87ea16d5bc6224c45a074193cc.sealed', 'store.lock']);
    assert.strictEqual(((globalThis as Record<symbol, unknown>)[Symbol.for('tasselli.contextStore.held')] as Set<string>).size > 0, true);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
