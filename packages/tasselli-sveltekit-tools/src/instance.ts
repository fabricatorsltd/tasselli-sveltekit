import { readFileSync, unlinkSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// One process per directory: a dev server per checkout, or the single process allowed to own a file-based store.
// The lock is a file holding the owner's process id, created exclusively.

export interface InstanceOptions {
  /** The lock file name inside the directory. Defaults to `instance.lock`. */
  name?: string;
  /**
   * Replace a lock whose process no longer runs. Off by default: a stale lock is reported, so an operator checks
   * that no other host shares the directory before removing it.
   */
  replaceStale?: boolean;
}

export class InstanceLockError extends Error {
  readonly reason: 'held' | 'stale' | 'invalid';

  constructor(reason: InstanceLockError['reason'], message: string) {
    super(message);
    this.name = 'InstanceLockError';
    this.reason = reason;
  }
}

/** Takes the lock and returns its release function. The lock is also released when the process exits. */
export async function acquireInstance(directory: string, options: InstanceOptions = {}): Promise<() => Promise<void>> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, options.name ?? 'instance.lock');
  const own = String(process.pid);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(path, own, { flag: 'wx', mode: 0o600 });
      // A dev server may finish shutting down before asynchronous cleanup runs.
      const releaseOnExit = () => {
        try {
          if (readFileSync(path, 'utf8') === own) unlinkSync(path);
        } catch {
          // Already gone.
        }
      };
      process.once('exit', releaseOnExit);
      return async () => {
        process.off('exit', releaseOnExit);
        if ((await readFile(path, 'utf8').catch(() => '')) === own) await unlink(path);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const pid = Number(await readFile(path, 'utf8').catch(() => ''));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new InstanceLockError('invalid', `Invalid instance lock ${path}; inspect it before restarting.`);
      try {
        process.kill(pid, 0);
      } catch (failure) {
        // EPERM: the process exists but belongs to another user, so the lock is held.
        if ((failure as NodeJS.ErrnoException).code === 'EPERM') throw new InstanceLockError('held', `Process ${pid} already owns ${directory}.`);
        if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') throw failure;
        if (options.replaceStale && attempt === 0) {
          await unlink(path).catch(() => undefined);
          continue;
        }
        throw new InstanceLockError('stale', `Stale instance lock ${path} (process ${pid} is gone); verify and remove it before restarting.`);
      }
      throw new InstanceLockError('held', `Process ${pid} already owns ${directory}.`);
    }
  }
  throw new InstanceLockError('held', `Could not take the instance lock ${path}.`);
}
