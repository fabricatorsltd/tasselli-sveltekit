// Owner-scoped client state: what a tab reuses belongs to one signed-in person and one product scope (a tenant, a
// company), and work started for one owner never lands in another's. Workers-safe and free of browser globals; the
// product injects its fetches, keys and clock. Nothing here persists: entries live in memory only.

/**
 * A lifecycle lease: a component activates it while mounted and takes a generation for each piece of work; work whose
 * generation is no longer current (a newer start, an unmount, an owner change) must drop its result.
 */
export class LifecycleLease {
  #generation = 0;
  #alive = false;

  activate(): void {
    this.#alive = true;
  }

  /** A generation for new work, or undefined when the lease is not active. */
  begin(): number | undefined {
    return this.#alive ? ++this.#generation : undefined;
  }

  /** Whether work of `generation` may still apply its result. */
  current(generation: number | undefined): boolean {
    return generation !== undefined && this.#alive && generation === this.#generation;
  }

  /** Ends the lease: every generation handed out is stale. */
  dispose(): void {
    this.#alive = false;
    this.#generation += 1;
  }
}

/** The owner of client state: an immutable user id (null when nobody is signed in) and the product scope, outermost first. */
export interface StateOwner {
  userId: string | null;
  scope?: readonly string[];
}

/** A read that was in flight when the owner changed: its answer belongs to the previous owner and is withheld. */
export class OwnerChangedError extends Error {
  constructor() {
    super('The owner changed while the read ran.');
    this.name = 'OwnerChangedError';
  }
}

export interface ScopedCacheOptions {
  now?: () => number;
  /** Defaults to true in a browser only: on a server a module-level cache would be shared by every person's request. */
  enabled?: boolean;
}

export interface ScopedLoad<T> {
  value: T;
  fromCache: boolean;
  /** A background refresh of a stale entry; a failed one keeps the last good value. */
  refreshing?: Promise<T>;
}

const part = (value: string) => {
  if (typeof value !== 'string' || !value || value.includes('\u0000')) throw new TypeError('A cache key part is a non-empty string.');
  return value;
};

/**
 * An in-memory stale-while-revalidate cache for stable reads (catalogs, lookup tables), scoped to one owner. Keys are
 * `[name, version]` under the current owner and scope; nothing is cached without a signed-in owner. `setOwner` with
 * another user drops every entry, and a read in flight then rejects with `OwnerChangedError` instead of answering
 * the previous owner's data (it never fills the cache either); `invalidate(scope)` drops only the entries under that
 * scope prefix. Not for volatile or permission-bearing reads (the state, permissions, members).
 */
export function createScopedCache(options: ScopedCacheOptions = {}) {
  const now = options.now ?? Date.now;
  const enabled = options.enabled ?? typeof window !== 'undefined';
  const entries = new Map<string, { value: unknown; savedAt: number; ttl: number; scope: readonly string[]; generation: number }>();
  const inflight = new Map<string, Promise<unknown>>();
  let owner: StateOwner = { userId: null };
  let generation = 0;
  // Moves only when the owner's user changes: a read that started under another one never answers.
  let ownerGeneration = 0;
  const scopeGeneration = new Map<string, number>();
  const scopeKey = (scope: readonly string[]) => scope.map(part).join('\u0000');
  const keyOf = (scope: readonly string[], name: string, version: number) => {
    if (!Number.isSafeInteger(version) || version < 0) throw new TypeError('A cache version is a non-negative integer.');
    return `${owner.userId}\u0001${scopeKey(scope)}\u0001${part(name)}:v${version}`;
  };
  // A fetch fills the cache only when neither the owner nor any prefix of its scope changed meanwhile.
  const stamp = (scope: readonly string[]) => [generation, ...scope.map((_, index) => scopeGeneration.get(scopeKey(scope.slice(0, index + 1))) ?? 0)].join(',');

  function fetchInto<T>(key: string, scope: readonly string[], fetcher: () => Promise<T>, ttl: number): Promise<T> {
    const running = inflight.get(key);
    if (running) return running as Promise<T>;
    const started = stamp(scope);
    const request = fetcher()
      .then((value) => {
        if (stamp(scope) === started) entries.set(key, { value, savedAt: now(), ttl, scope, generation });
        return value;
      })
      .finally(() => {
        if (inflight.get(key) === request) inflight.delete(key);
      });
    inflight.set(key, request);
    return request;
  }

  return {
    /** The owner the cache serves. */
    get owner(): StateOwner {
      return owner;
    },
    /**
     * Sets the owner. Another user (or a sign-out) drops every entry and every read in flight; the same user with
     * another scope keeps entries of other scopes, which are keyed by scope anyway.
     */
    setOwner(next: StateOwner): void {
      const scope = [...(next.scope ?? [])].map(part);
      if (next.userId !== owner.userId) {
        generation += 1;
        ownerGeneration += 1;
        entries.clear();
        inflight.clear();
      }
      owner = { userId: next.userId, scope };
    },
    /** Reads `name` at `version` under the owner's scope (or `scope`), from the cache while fresh. */
    async load<T>(name: string, version: number, fetcher: () => Promise<T>, ttlMs: number, scope: readonly string[] = owner.scope ?? []): Promise<ScopedLoad<T>> {
      const started = ownerGeneration;
      const sameOwner = <V>(value: V): V => {
        if (ownerGeneration !== started) throw new OwnerChangedError();
        return value;
      };
      if (!enabled || owner.userId === null) return { value: sameOwner(await fetcher()), fromCache: false };
      const key = keyOf(scope, name, version);
      const entry = entries.get(key);
      if (!entry || entry.generation !== generation) return { value: sameOwner(await fetchInto(key, scope, fetcher, ttlMs)), fromCache: false };
      if (now() - entry.savedAt < entry.ttl) return { value: entry.value as T, fromCache: true };
      const refreshing = fetchInto(key, scope, fetcher, ttlMs).then(sameOwner);
      refreshing.catch(() => {});
      return { value: entry.value as T, fromCache: true, refreshing };
    },
    /** Drops the entries under `scope` (a prefix; `[]` drops all), and keeps reads in flight under it from filling. */
    invalidate(scope: readonly string[] = []): void {
      if (scope.length === 0) {
        generation += 1;
        entries.clear();
        inflight.clear();
        return;
      }
      const prefix = scopeKey(scope);
      scopeGeneration.set(prefix, (scopeGeneration.get(prefix) ?? 0) + 1);
      for (const [key, entry] of entries) if (scopeKey(entry.scope.slice(0, scope.length)) === prefix) entries.delete(key);
      for (const key of inflight.keys()) {
        const held = key.split('\u0001')[1]!;
        if (held === prefix || held.startsWith(`${prefix}\u0000`)) inflight.delete(key);
      }
    },
    get size(): number {
      return entries.size;
    },
  };
}

/** A revisioned record as a product's preference read answers it. */
export interface RevisionedRecord<V> {
  revision: number;
  values: V;
}

/**
 * Settles a save whose answer was lost, from a fresh read, without ever sending a different payload:
 * - `saved`: the record holds exactly what was sent, at a newer revision;
 * - `not-applied`: the record is still at the base revision, so the same payload may be sent again;
 * - `conflict`: anything else (another save won, or the read is older); show it, never overwrite blindly.
 * `same` compares values (for example the canonical form of preferences).
 */
export function reconcileLostSave<V>(sent: { baseRevision: number; values: V }, read: RevisionedRecord<V>, same: (left: V, right: V) => boolean): 'saved' | 'not-applied' | 'conflict' {
  if (!Number.isSafeInteger(read.revision) || !Number.isSafeInteger(sent.baseRevision)) return 'conflict';
  if (read.revision > sent.baseRevision && same(read.values, sent.values)) return 'saved';
  if (read.revision === sent.baseRevision) return 'not-applied';
  return 'conflict';
}
