// Node-only: sealed context files on one process. Workers products need another ContextStore.
/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { chmod, link, mkdir, opendir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContextStore, StoredContext } from './context.ts';

export interface FileContextStoreOptions {
  /** An absolute directory only this process uses; created with mode 0700. */
  directory: string;
  /** Records not written for this long are deleted; the whole directory is checked at most once an hour. Defaults to 31 days. */
  pruneAfterMs?: number;
  /**
   * Take over a lock whose process no longer runs. Off by default: a stale lock of another process id is reported,
   * so an operator checks that no other process shares the directory before removing it. A lock holding this
   * process's own id (a restart after a crash, typical for process id 1 in a container) is always taken over.
   */
  replaceStale?: boolean;
}

const fileName = (browserId: string) => `${createHash('sha256').update(browserId).digest('hex')}.sealed`;
const recordPattern = /^([a-f0-9]{64}\.sealed)(?:\.[A-Za-z0-9_-]{16,}\.tmp)?$/;
const pruneBatch = 500;
const heldDirectories = new Set<string>();

function refusal(code: 'ESTORELOCKED' | 'ESTORESTALE', message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Sealed files, one per browser, written through a temporary file and a rename. Versions are tracked in this process,
 * and a lock file (`store.lock`, holding the process id and a random instance token) refuses a second process on the
 * same directory: the store is for a single node. A lock of this process id (a restart after a crash) is taken
 * over; a stale lock of another process id is reported unless `replaceStale` is set.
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
    if (heldDirectories.has(path)) throw refusal('ESTORELOCKED', `This process already has a store on ${directory}.`);
    const own = `${process.pid} ${crypto.randomUUID()}`;
    for (let attempt = 0; ; attempt++) {
      try {
        await writeFile(path, own, { flag: 'wx', mode: 0o600 });
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }
      const holder = (await readFile(path, 'utf8').catch(() => '')).trim();
      const pid = Number(holder.split(' ')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw refusal('ESTORESTALE', `Invalid store lock ${path}; verify no other process uses the directory, then remove it.`);
      // This process id with another token is this process before a restart: a container restarts as the same pid,
      // and SINGLE_NODE rules out another host on the volume. A foreign pid is taken over only when it is gone and
      // replaceStale allows it.
      let takeOver = pid === process.pid;
      if (!takeOver) {
        try {
          process.kill(pid, 0);
          throw refusal('ESTORELOCKED', `Process ${pid} owns the context store ${directory}.`);
        } catch (failure) {
          const code = (failure as { code?: string }).code;
          if (code === 'ESTORELOCKED') throw failure;
          if (code === 'EPERM') throw refusal('ESTORELOCKED', `Process ${pid} owns the context store ${directory}.`);
          if (code !== 'ESRCH') throw failure;
          if (!options.replaceStale) throw refusal('ESTORESTALE', `Stale store lock ${path} (process ${pid} is gone); verify no other process uses the directory, then remove it.`);
          takeOver = true;
        }
      }
      if (attempt > 0) throw refusal('ESTORELOCKED', `Another process took ${directory} while its lock was replaced.`);
      // Moved aside, then checked: only the lock that was read is discarded; a lock another process wrote meanwhile
      // is put back.
      const aside = `${path}.stale-${process.pid}-${Date.now()}`;
      try {
        await rename(path, aside);
      } catch {
        continue;
      }
      const moved = (await readFile(aside, 'utf8').catch(() => '')).trim();
      if (moved !== holder) {
        await link(aside, path).catch(() => undefined);
        await unlink(aside).catch(() => undefined);
        throw refusal('ESTORELOCKED', `Another process took ${directory} while its lock was replaced.`);
      }
      await unlink(aside).catch(() => undefined);
    }
    heldDirectories.add(path);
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
