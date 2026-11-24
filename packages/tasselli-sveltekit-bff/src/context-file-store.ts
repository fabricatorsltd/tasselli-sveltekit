// Node-only: sealed context files on one process. Workers products need another ContextStore.
/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContextStore, StoredContext } from './context.ts';

export interface FileContextStoreOptions {
  /** An absolute directory only this process uses; created with mode 0700. */
  directory: string;
  /** Records not written for this long are deleted, at most once an hour. Defaults to 31 days. */
  pruneAfterMs?: number;
}

const fileName = (browserId: string) => `${createHash('sha256').update(browserId).digest('hex')}.sealed`;
const recordPattern = /^[a-f0-9]{64}\.sealed(?:\.[A-Za-z0-9_-]{16,}\.tmp)?$/;

/**
 * Sealed files, one per browser, written through a temporary file and a rename. Versions are tracked in this process,
 * and a lock file (`store.lock`, holding the process id) refuses a second process on the same directory: the store
 * is for a single node. A stale lock left by a crash is reported, not replaced, so an operator checks first.
 */
export function fileContextStore(options: FileContextStoreOptions): ContextStore {
  const { directory } = options;
  const pruneAfter = options.pruneAfterMs ?? 31 * 86_400_000;
  const versions = new Map<string, number>();
  let ready: Promise<void> | undefined;
  let nextPrune = 0;

  async function lock() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, 'store.lock');
    const own = String(process.pid);
    try {
      await writeFile(path, own, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as { code?: string }).code !== 'EEXIST') throw error;
      const holder = (await readFile(path, 'utf8').catch(() => '')).trim();
      if (holder !== own) {
        const pid = Number(holder);
        let alive = true;
        try {
          if (!Number.isSafeInteger(pid) || pid <= 0) throw Object.assign(new Error('invalid'), { code: 'EINVAL' });
          process.kill(pid, 0);
        } catch (failure) {
          alive = (failure as { code?: string }).code === 'EPERM';
        }
        const error = new Error(alive ? `Another process owns the context store ${directory}.` : `Stale or invalid store lock ${path}; verify no other process uses the directory, then remove it.`);
        throw Object.assign(error, { code: alive ? 'ESTORELOCKED' : 'ESTORESTALE' });
      }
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
    if (!(await exists(join(directory, fileName(browserId))))) {
      versions.delete(browserId);
      return null;
    }
    return versions.get(browserId) ?? 0;
  }

  async function put(browserId: string, sealed: Uint8Array, version: number) {
    const path = join(directory, fileName(browserId));
    const temporary = `${path}.${crypto.randomUUID().replaceAll('-', '')}.tmp`;
    await writeFile(temporary, sealed, { mode: 0o600 });
    await rename(temporary, path);
    versions.set(browserId, version);
  }

  async function prune() {
    if (nextPrune > Date.now()) return;
    nextPrune = Date.now() + 3_600_000;
    try {
      for (const name of (await readdir(directory)).filter((value) => recordPattern.test(value)).slice(0, 1000)) {
        const path = join(directory, name);
        try {
          if ((await stat(path)).mtimeMs < Date.now() - pruneAfter) await unlink(path);
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
        }
      }
    } catch {
      // Housekeeping never fails a request.
    }
  }

  return {
    async read(browserId): Promise<StoredContext | null> {
      await prepare();
      void prune();
      try {
        const sealed = new Uint8Array(await readFile(join(directory, fileName(browserId))));
        const version = versions.get(browserId) ?? 0;
        versions.set(browserId, version);
        return { sealed, version };
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
          versions.delete(browserId);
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
      versions.delete(fromId);
      return 1;
    },
    async remove(browserId) {
      await prepare();
      await unlink(join(directory, fileName(browserId))).catch((error: { code?: string }) => {
        if (error.code !== 'ENOENT') throw error;
      });
      versions.delete(browserId);
    },
  };
}
