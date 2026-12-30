// The context store of a development server. `/context/development` leads here under the export condition `development`,
// which Vite sets for `vite dev`, and to context-development-refused.ts under every other one. `/context/development/store`
// leads here always.
import type { ContextStore, StoredContext } from './context.ts';
import { recordLifetimes } from './internal/record-lifetime.ts';

interface DevelopmentRecord extends StoredContext {
  expiresAt: number;
}

// Kept on the global object, so the records survive a module that Vite loads again. Bytes and numbers only: a Worker may
// not touch what another of its requests is waiting for.
const recordsKey = Symbol.for('tasselli.contextStore.development');
const keptMs = 31 * 86_400_000;

/**
 * Sealed contexts in the memory of a development server that runs in the Workers runtime, with no Durable Object. They
 * survive the reload of a module and not a restart. Never for production: the context layer answers 503
 * `Bff.InvalidConfiguration` unless the public origin is on this machine (`localhost`, a name under it, or a loopback
 * address), and `/context/development` holds only a function that throws in a production build. On Node use `fileContextStore`, in `vite dev` too.
 */
export function developmentContextStore(): ContextStore {
  const records = ((globalThis as Record<symbol, unknown>)[recordsKey] ??= new Map<string, DevelopmentRecord>()) as Map<string, DevelopmentRecord>;
  const live = (name: string) => {
    const record = records.get(name);
    return record && record.expiresAt > Date.now() ? record : undefined;
  };
  const put = (name: string, sealed: Uint8Array, version: number) => {
    const now = Date.now();
    for (const [other, record] of records) if (record.expiresAt <= now) records.delete(other);
    records.set(name, { sealed: new Uint8Array(sealed), version, expiresAt: now + Math.min(keptMs, recordLifetimes.get(sealed) ?? keptMs) });
    return version;
  };
  return Object.freeze({
    development: true as const,
    async read(name: string) {
      const record = live(name);
      return record ? { sealed: new Uint8Array(record.sealed), version: record.version } : null;
    },
    async write(name: string, sealed: Uint8Array, expectedVersion: number | null) {
      const current = live(name)?.version ?? null;
      return current === expectedVersion ? put(name, sealed, (current ?? 0) + 1) : false;
    },
    async rotate(fromName: string, toName: string, sealed: Uint8Array, expectedVersion: number | null) {
      if (fromName === toName || live(toName) || (live(fromName)?.version ?? null) !== expectedVersion) return false;
      put(toName, sealed, 1);
      records.delete(fromName);
      return 1;
    },
    async remove(name: string) {
      records.delete(name);
    },
  });
}
