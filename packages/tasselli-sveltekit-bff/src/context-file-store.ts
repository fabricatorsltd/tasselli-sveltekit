// Node-only: sealed context files on one process. Workers products use /context/durable-object.
/// <reference types="node" />
import { createHash } from 'node:crypto';
import { readFileSync, unlinkSync } from 'node:fs';
import { chmod, link, mkdir, open, opendir, readFile, realpath, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ContextStore, StoredContext } from './context.ts';
import { recordLifetimes } from './internal/record-lifetime.ts';
import { digestStores } from './internal/record-name.ts';

export interface FileContextStoreOptions {
  /** An absolute directory only this process uses; created with mode 0700. */
  directory: string;
  /**
   * Records not written for this long read as absent and are deleted; the whole directory is checked at most once an
   * hour. Defaults to 31 days. The record of a browser without a session goes 4 hours after its last write, unless it
   * holds more.
   */
  pruneAfterMs?: number;
  /**
   * Take over a lock whose process no longer runs. Off by default: a stale lock of another process id is reported,
   * so an operator checks that no other process shares the directory before removing it. A lock holding this
   * process's own id (a restart after a crash, typical for process id 1 in a container) is always taken over. With
   * it, an empty or unreadable lock older than 10 seconds is taken over too.
   */
  replaceStale?: boolean;
}

export interface FileContextStore extends ContextStore {
  /**
   * Stops pruning, releases the directory in this process and deletes the lock file if it is still this store's.
   * Every later call of the store throws.
   */
  close(): Promise<void>;
}

const fileName = (key: string) => `${createHash('sha256').update(key).digest('hex')}.sealed`;
// The file of a key whose SHA-256 the caller already took, as base64url.
const digestFileName = (digest: string) => `${Buffer.from(digest, 'base64url').toString('hex')}.sealed`;
const recordPattern = /^([a-f0-9]{64}\.sealed)(?:\.[A-Za-z0-9_-]{16,}\.tmp)?$/;
const pruneBatch = 500;
// Directories held in this process, by real path, shared by every copy of this module.
const heldKey = Symbol.for('tasselli.contextStore.held');
const heldDirectories: Set<string> = ((globalThis as Record<symbol, unknown>)[heldKey] ??= new Set<string>()) as Set<string>;
const unreadableLockAgeMs = 10_000;
// How long a write trusts the last look at the lock file.
const ownerCheckMs = 1_000;

function refusal(code: 'ESTORELOCKED' | 'ESTORESTALE', message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * Sealed files, one per browser, written through a temporary file and a rename. Versions are tracked in this process,
 * and a lock file (`store.lock`, holding the process id and a random instance token) refuses a second process on the
 * same directory: the store is for a single node. A lock of this process id (a restart after a crash) is taken
 * over; a stale lock of another process id is reported unless `replaceStale` is set.
 */
export function fileContextStore(options: FileContextStoreOptions): FileContextStore {
  const { directory } = options;
  const pruneAfter = options.pruneAfterMs ?? 31 * 86_400_000;
  if (!(pruneAfter > 0)) throw new TypeError('pruneAfterMs must be a positive number of milliseconds.');
  const versions = new Map<string, number>();
  let ready: Promise<void> | undefined;
  let nextPrune = 0;
  let closed = false;
  let held: { real: string; path: string; own: string; onExit: () => void } | undefined;

  async function lock() {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (((await stat(directory)).mode & 0o077) !== 0) await chmod(directory, 0o700);
    const real = await realpath(directory);
    const path = join(real, 'store.lock');
    if (heldDirectories.has(real)) throw refusal('ESTORELOCKED', `This process already has a store on ${directory}.`);
    heldDirectories.add(real);
    try {
      held = await acquire(real, path);
    } catch (error) {
      heldDirectories.delete(real);
      throw error;
    }
  }

  async function acquire(real: string, path: string) {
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
      const readable = Number.isSafeInteger(pid) && pid > 0;
      if (!readable) {
        // A starting process creates the file before it writes its id, so only an old unreadable lock is stale.
        const age = Date.now() - ((await stat(path).catch(() => undefined))?.mtimeMs ?? Date.now());
        if (!options.replaceStale || age < unreadableLockAgeMs) throw refusal('ESTORESTALE', `Invalid store lock ${path}; verify no other process uses the directory, then remove it.`);
      }
      // This process id with another token is this process before a restart: a container restarts as the same pid,
      // and SINGLE_NODE rules out another host on the volume. A foreign pid is taken over only when it is gone and
      // replaceStale allows it.
      let takeOver = !readable || pid === process.pid;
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
    const onExit = () => {
      try {
        if (readFileSync(path, 'utf8') === own) unlinkSync(path);
      } catch {
        // Already gone.
      }
    };
    process.once('exit', onExit);
    return { real, path, own, onExit };
  }

  const prepare = () => {
    if (closed) throw new Error(`The context store on ${directory} is closed.`);
    return (ready ??= lock().catch((error) => {
      ready = undefined;
      throw error;
    }));
  };

  // Whether the directory is still this store's. Another container on the volume can run under the same process id: it
  // takes the lock over as after a restart, while this process still serves. From then on this store writes and removes
  // nothing, whatever the lock says later: its versions count only its own writes. A lock file that is missing names
  // nobody else.
  let checkedAt = 0;
  let checking: Promise<void> | undefined;
  let lost = false;

  async function look() {
    if (!held) return;
    const { path, own } = held;
    const at = Date.now();
    const holder = await readFile(path, 'utf8').catch((error: { code?: string }) => {
      if (error.code !== 'ENOENT') throw error;
      return own;
    });
    lost = holder !== own;
    checkedAt = at;
  }

  async function prepareWrite() {
    await prepare();
    const age = Date.now() - checkedAt;
    if (!lost && (age < 0 || age >= ownerCheckMs)) {
      await (checking ??= look().finally(() => {
        checking = undefined;
      }));
    }
    if (lost) throw refusal('ESTORELOCKED', `Another process took the context store ${directory}.`);
  }

  // A record past its time is absent for every call, whether or not the walk has come to its file.
  const overdue = (modified: number) => modified < Date.now() - pruneAfter;

  async function modifiedAt(path: string): Promise<number | undefined> {
    try {
      return (await stat(path)).mtimeMs;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  // Whether the store holds what the writer names: the version it read, or null for no record. A record whose time ended
  // after that read may still be named.
  async function holds(name: string, expected: number | null): Promise<boolean> {
    const modified = await modifiedAt(join(directory, name));
    if (modified === undefined) {
      versions.delete(name);
      return expected === null;
    }
    return expected === null ? overdue(modified) : expected === (versions.get(name) ?? 0);
  }

  // The walk and a write never meet on one file: the walk leaves a file that is being written, and a write waits for the
  // walk to remove the file it replaces. `written` counts the writes that ended: a date the walk asked for before one of
  // them may be that of the file it replaced.
  const writing = new Set<string>();
  let written = 0;
  let removing: { name: string; done: Promise<void> } | undefined;

  async function put(name: string, sealed: Uint8Array): Promise<number> {
    const path = join(directory, name);
    const temporary = `${path}.${crypto.randomUUID().replaceAll('-', '')}.tmp`;
    const version = (versions.get(name) ?? 0) + 1;
    writing.add(name);
    try {
      await writeFile(temporary, sealed, { mode: 0o600 });
      const kept = recordLifetimes.get(sealed);
      if (kept !== undefined && kept < pruneAfter) {
        // Dated back, so it is `pruneAfter` old when its own time is over, also after a restart. A file system that
        // refuses the date keeps the record for the usual time.
        const date = Math.max(0, Date.now() - pruneAfter + kept) / 1000;
        await utimes(temporary, date, date).catch(() => undefined);
      }
      if (removing?.name === name) await removing.done;
      await rename(temporary, path);
      versions.set(name, version);
      return version;
    } finally {
      writing.delete(name);
      written++;
    }
  }

  let pruning: Promise<void> | undefined;

  function prune() {
    if (closed || lost || pruning || nextPrune > Date.now()) return;
    nextPrune = Date.now() + 3_600_000;
    pruning = walk().finally(() => {
      pruning = undefined;
    });
  }

  async function walk() {
    try {
      let seen = 0;
      await prepareWrite();
      for await (const entry of await opendir(directory)) {
        if (closed || lost) break;
        const match = recordPattern.exec(entry.name);
        if (!match) continue;
        const path = join(directory, entry.name);
        try {
          const name = match[1]!;
          const before = written;
          // Left for the next walk otherwise: no call reads a record past its time.
          if (overdue((await stat(path)).mtimeMs) && !writing.has(name) && written === before) {
            const removal = unlink(path);
            removing = { name, done: removal.catch(() => undefined) };
            await removal;
            if (entry.name === name) versions.delete(name);
          }
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
        } finally {
          removing = undefined;
        }
        // The whole directory is walked, in batches that let requests run in between.
        if (++seen % pruneBatch === 0) {
          await new Promise((resolve) => setImmediate(resolve));
          await prepareWrite();
        }
      }
    } catch {
      // Housekeeping never fails a request.
    }
  }

  async function close() {
    if (closed) return;
    closed = true;
    await ready?.catch(() => undefined);
    await pruning;
    if (!held) return;
    const { real, path, own, onExit } = held;
    held = undefined;
    process.off('exit', onExit);
    if ((await readFile(path, 'utf8').catch(() => '')) === own) await unlink(path).catch(() => undefined);
    heldDirectories.delete(real);
  }

  // The store over its files, by the way a key names its file.
  const records = (fileOf: (key: string) => string): ContextStore => ({
    singleNode: true,
    async read(key): Promise<StoredContext | null> {
      const name = fileOf(key);
      await prepare();
      prune();
      try {
        const file = await open(join(directory, name));
        let sealed: Uint8Array;
        try {
          if (overdue((await file.stat()).mtimeMs)) return null;
          sealed = new Uint8Array(await file.readFile());
        } finally {
          await file.close();
        }
        const version = versions.get(name) ?? 0;
        versions.set(name, version);
        return { sealed, version };
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT') {
          versions.delete(name);
          return null;
        }
        throw error;
      }
    },
    async write(key, sealed, expectedVersion) {
      await prepareWrite();
      const name = fileOf(key);
      return (await holds(name, expectedVersion)) && put(name, sealed);
    },
    async rotate(fromKey, toKey, sealed, expectedVersion) {
      await prepareWrite();
      const [from, to] = [fileOf(fromKey), fileOf(toKey)];
      if (!(await holds(from, expectedVersion)) || !(await holds(to, null))) return false;
      const version = await put(to, sealed);
      await unlink(join(directory, from)).catch((error: { code?: string }) => {
        if (error.code !== 'ENOENT') throw error;
      });
      versions.delete(from);
      return version;
    },
    async remove(key) {
      await prepareWrite();
      const name = fileOf(key);
      await unlink(join(directory, name)).catch((error: { code?: string }) => {
        if (error.code !== 'ENOENT') throw error;
      });
      versions.delete(name);
    },
  });

  const store: FileContextStore = { ...records(fileName), close };
  digestStores.set(store, { store: records(digestFileName), prefix: '' });
  return store;
}
