// Node-only: sealed context files on one process. Workers products need another ContextStore.
/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { chmod, mkdir, opendir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContextStore, StoredContext } from './context.ts';

export interface FileContextStoreOptions {
  /** An absolute directory only this process uses; created with mode 0700. */
  directory: string;
  /** Records not written for this long are deleted; the whole directory is checked at most once an hour. Defaults to 31 days. */
  pruneAfterMs?: number;
}

const fileName = (browserId: string) => `${createHash('sha256').update(browserId).digest('hex')}.sealed`;
const recordPattern = /^([a-f0-9]{64}\.sealed)(?:\.[A-Za-z0-9_-]{16,}\.tmp)?$/;
const pruneBatch = 500;

/**
 * Sealed files, one per browser, written through a temporary file and a rename. Versions are tracked in this process,
 * and a lock file (`store.lock`, holding the process id and a random instance token) refuses a second process on the
 * same directory, also one with the same process id in another container: the store is for a single node. A stale
 * lock left by a crash is reported, not replaced, so an operator checks first.
 */
export function fileContextStore(options: FileContextStoreOptions): ContextStore {
  const { directory } = options;
  const pruneAfter = options.pruneAfterMs ?? 31 * 86_400_000;
  const versions = new Map<string, number>();
  let ready: Promise<void> | undefined;
  let nextPrune = 0;

  async function lock() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (((await stat(directory)).mode & 0o077) !== 0) await chmod(directory, 0o700);
    const path = join(directory, 'store.lock');
    const own = `${process.pid} ${crypto.randomUUID()}`;
    try {
      await writeFile(path, own, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
      const holder = (await readFile(path, 'utf8').catch(() => '')).trim();
      const pid = Number(holder.split(' ')[0]);
      let alive = true;
      try {
        // The same process id with another token is another container sharing the volume, or this one before a
        // restart: neither can be told apart from here, so an operator decides.
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
        process.kill(pid, 0);
      } catch (failure) {
        alive = (failure as { code?: string }).code === 'EPERM';
      }
      const refusal = new Error(alive ? `Another process owns the context store ${directory}.` : `Stale or invalid store lock ${path}; verify no other process uses the directory, then remove it.`);
      throw Object.assign(refusal, { code: alive ? 'ESTORELOCKED' : 'ESTORESTALE' });
    }
    process.once('exit', () => {
      try {
        if (readFileSync(path, 'utf8') === own) unlinkSync(path);
      } catch {
        // Already gone.
      }
    });
  }

  const prepare = () => (ready ??= lock().catch((error) => {
    ready = undefined;
    throw error;
  }));

  async function exists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return false;
      throw error;
    }
  }

  async function current(browserId: string): Promise<number | null> {
    const name = fileName(browserId);
    if (!(await exists(join(directory, name)))) {
      versions.delete(name);
      return null;
    }
    return versions.get(name) ?? 0;
  }

  async function put(browserId: string, sealed: Uint8Array, version: number) {
    const path = join(directory, fileName(browserId));
    const temporary = `${path}.${crypto.randomUUID().replaceAll('-', '')}.tmp`;
    await writeFile(temporary, sealed, { mode: 0o600 });
    await rename(temporary, path);
    versions.set(fileName(browserId), version);
  }

  let pruning = false;

  async function prune() {
    if (pruning || nextPrune > Date.now()) return;
    nextPrune = Date.now() + 3_600_000;
    pruning = true;
    try {
      let seen = 0;
      for await (const entry of await opendir(directory)) {
        const match = recordPattern.exec(entry.name);
        if (!match) continue;
        const path = join(directory, entry.name);
        try {
          if ((await stat(path)).mtimeMs < Date.now() - pruneAfter) {
            await unlink(path);
            if (entry.name === match[1]) versions.delete(match[1]!);
          }
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
        }
        // The whole directory is walked, in batches that let requests run in between.
        if (++seen % pruneBatch === 0) await new Promise((resolve) => setImmediate(resolve));
      }
    } catch {
      // Housekeeping never fails a request.
    } finally {
      pruning = false;
    }
  }

  return {
    async read(browserId): Promise<StoredContext | null> {
      await prepare();
      void prune();
      try {
        const name = fileName(browserId);
        const sealed = new Uint8Array(await readFile(join(directory, name)));
        const version = versions.get(name) ?? 0;
        versions.set(name, version);
        return { sealed, version };
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
          versions.delete(fileName(browserId));
          return null;
        }
        throw error;
      }
    },
    async write(browserId, sealed, expectedVersion) {
      await prepare();
      const version = await current(browserId);
      if (version !== expectedVersion) return false;
      await put(browserId, sealed, (version ?? 0) + 1);
      return (version ?? 0) + 1;
    },
    async rotate(fromId, toId, sealed, expectedVersion) {
      await prepare();
      if ((await current(fromId)) !== expectedVersion || (await current(toId)) !== null) return false;
      await put(toId, sealed, 1);
      await unlink(join(directory, fileName(fromId))).catch((error: { code?: string }) => {
        if (error.code !== 'ENOENT') throw error;
      });
      versions.delete(fileName(fromId));
      return 1;
    },
    async remove(browserId) {
      await prepare();
      await unlink(join(directory, fileName(browserId))).catch((error: { code?: string }) => {
        if (error.code !== 'ENOENT') throw error;
      });
      versions.delete(fileName(browserId));
    },
  };
}
