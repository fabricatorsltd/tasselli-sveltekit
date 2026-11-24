import { readFileSync, unlinkSync } from 'node:fs';
import { link, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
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
  /**
   * For SIGINT and SIGTERM that nothing else handles: release the lock and raise the signal again, so the process ends
   * at once as it would have, without a stale lock (Node runs no exit handlers when a signal ends the process). When
   * the host or a tool handles the signal, the lock is left alone: the host's shutdown path calls the release
   * function after its own cleanup, so the lock never disappears while the process still writes. Defaults to true.
   */
  releaseOnSignals?: boolean;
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
      const signals: NodeJS.Signals[] = options.releaseOnSignals === false ? [] : ['SIGINT', 'SIGTERM'];
      // Handlers registered before the lock (Node removes a once handler before calling it, so they cannot be counted
      // when the signal arrives) and after it both mean someone else owns the shutdown.
      const othersAtInstall = new Map(signals.map((signal) => [signal, process.listenerCount(signal)]));
      const onSignal = (signal: NodeJS.Signals) => {
        const othersNow = process.listenerCount(signal) - 1;
        if (othersNow > 0) return;
        if ((othersAtInstall.get(signal) ?? 0) > 0) {
          // The host's once handler took this signal; step aside so a second one gets Node's default and can force-quit.
          process.off(signal, onSignal);
          return;
        }
        releaseOnExit();
        for (const name of signals) process.off(name, onSignal);
        process.kill(process.pid, signal);
      };
      for (const signal of signals) process.on(signal, onSignal);
      return async () => {
        process.off('exit', releaseOnExit);
        for (const signal of signals) process.off(signal, onSignal);
        if ((await readFile(path, 'utf8').catch(() => '')) === own) await unlink(path);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      // A competitor may have created the file and not written its pid yet.
      let content = '';
      for (let read = 0; read < 5 && content === ''; read++) {
        content = await readFile(path, 'utf8').catch(() => '');
        if (content === '') await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const pid = Number(content);
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new InstanceLockError('invalid', `Invalid instance lock ${path}; inspect it before restarting.`);
      try {
        process.kill(pid, 0);
      } catch (failure) {
        // EPERM: the process exists but belongs to another user, so the lock is held.
        if ((failure as NodeJS.ErrnoException).code === 'EPERM') throw new InstanceLockError('held', `Process ${pid} already owns ${directory}.`);
        if ((failure as NodeJS.ErrnoException).code !== 'ESRCH') throw failure;
        if (options.replaceStale && attempt === 0) {
          // Moved aside atomically, then checked: only the stale lock is discarded. A fresh lock another process took
          // in the meantime is put back, and this attempt reports it as held.
          const aside = `${path}.stale-${process.pid}-${Date.now()}`;
          try {
            await rename(path, aside);
          } catch {
            continue;
          }
          if ((await readFile(aside, 'utf8').catch(() => '')) === content) {
            await unlink(aside).catch(() => undefined);
            continue;
          }
          await link(aside, path).catch(() => undefined);
          await unlink(aside).catch(() => undefined);
          throw new InstanceLockError('held', `Another process took ${directory} while its stale lock was replaced.`);
        }
        throw new InstanceLockError('stale', `Stale instance lock ${path} (process ${pid} is gone); verify and remove it before restarting.`);
      }
      throw new InstanceLockError('held', pid === process.pid ? `This process already owns ${directory}.` : `Process ${pid} already owns ${directory}.`);
    }
  }
  throw new InstanceLockError('held', `Could not take the instance lock ${path}.`);
}
