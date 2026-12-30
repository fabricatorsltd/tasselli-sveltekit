// Per-device UI preferences in localStorage under versioned keys (prefs:<name>:v<version>). Reads and writes are best
// effort: storage may be missing (server render), blocked (private mode) or full, and rendering never depends on it.
// Stored values are readable by anything running on the page, so they must not hold anything the person has not
// already been shown on this device. Browser-only: the server cannot read them, so they never reach the first HTML.

/** The slice of `Storage` the helpers use. */
export type PrefStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>;

export interface PrefSpec<T> {
  /** Lowercase letters, digits and hyphens. */
  name: string;
  /** A positive integer. A new shape of the value is a new version: the old key is simply no longer read. */
  version: number;
  /** `device` values are read for anyone on the device; `user` values only for the owner that wrote them. */
  scope: 'device' | 'user';
  fallback: T;
  /** Returns the value, or undefined when the stored one is not valid (the fallback applies). */
  parse: (value: unknown) => T | undefined;
}

const namePattern = /^[a-z][a-z0-9-]{0,63}$/;

/** Validates the spec once, at the place it is declared. */
export function definePref<T>(spec: PrefSpec<T>): PrefSpec<T> {
  if (!namePattern.test(spec.name)) throw new TypeError('A preference name is lowercase letters, digits and hyphens.');
  if (!Number.isSafeInteger(spec.version) || spec.version < 1) throw new TypeError('A preference version is a positive integer.');
  if (spec.scope !== 'device' && spec.scope !== 'user') throw new TypeError('A preference scope is device or user.');
  return Object.freeze({ ...spec });
}

export const prefKey = (spec: { name: string; version: number }): string => `prefs:${spec.name}:v${spec.version}`;

function storage(store?: PrefStore | null): PrefStore | undefined {
  try {
    return store ?? (typeof localStorage === 'undefined' ? undefined : localStorage);
  } catch {
    return undefined;
  }
}

/** The stored value, or the fallback when it is missing, malformed, invalid or belongs to another owner. */
export function readPref<T>(spec: PrefSpec<T>, owner?: string, store?: PrefStore | null): T {
  try {
    const raw = storage(store)?.getItem(prefKey(spec));
    if (raw === null || raw === undefined) return spec.fallback;
    const envelope = JSON.parse(raw) as { owner?: unknown; value?: unknown } | null;
    if (!envelope || typeof envelope !== 'object') return spec.fallback;
    if (spec.scope === 'user' && (!owner || envelope.owner !== owner)) return spec.fallback;
    return spec.parse(envelope.value) ?? spec.fallback;
  } catch {
    return spec.fallback;
  }
}

/** Stores the value; false when nothing was stored (no owner for a `user` value, or storage unavailable). */
export function writePref<T>(spec: PrefSpec<T>, value: T, owner?: string, store?: PrefStore | null): boolean {
  try {
    if (spec.scope === 'user' && !owner) return false;
    const target = storage(store);
    if (!target) return false;
    target.setItem(prefKey(spec), JSON.stringify(spec.scope === 'user' ? { owner, value } : { value }));
    return true;
  } catch {
    return false;
  }
}

/** On sign-out or identity change: every version of every `user` preference goes; `device` preferences stay. */
export function clearUserPrefs(specs: readonly PrefSpec<unknown>[], store?: PrefStore | null): void {
  const target = storage(store);
  if (!target) return;
  const prefixes = specs.filter((spec) => spec.scope === 'user').map((spec) => `prefs:${spec.name}:v`);
  if (!prefixes.length) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < target.length; index++) {
      const key = target.key(index);
      if (key && prefixes.some((prefix) => key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length)))) keys.push(key);
    }
    for (const key of keys) target.removeItem(key);
  } catch {
    // Storage is unreadable: nothing was stored that could be read back either.
  }
}
