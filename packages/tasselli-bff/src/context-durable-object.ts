// Workers only: sealed contexts in Cloudflare Durable Objects, one object per browser. Imports nothing from
// cloudflare:workers; the object speaks a small internal protocol over its fetch handler.
import type { ContextStore, StoredContext } from './context.ts';
import { recordLifetimes } from './internal/record-lifetime.ts';

/** The part of `DurableObjectStorage` the context object uses (the key-value API of both storage backends). */
export interface ContextObjectStorage {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  deleteAll(): Promise<unknown>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

/** The part of `DurableObjectState` the context object uses. */
export interface ContextObjectState {
  readonly storage: ContextObjectStorage;
}

/** The part of a `DurableObjectNamespace` binding the store uses. */
export interface ContextObjectNamespace {
  idFromName(name: string): unknown;
  get(id: never): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

export interface DurableObjectContextStoreOptions {
  /**
   * Records not written for this long are deleted by an alarm of their object, and read as absent once it passes.
   * Keep it at least the context lifetime (30 days by default). Defaults to 31 days; at most 400 days. The record of a
   * browser without a session goes 4 hours after its last write, unless it holds more.
   */
  pruneAfterMs?: number;
  /** The largest sealed record accepted, in bytes. Defaults to 131072 (128 KiB); at most 1048576. */
  maxRecordBytes?: number;
}

interface ContextRecord {
  key: string;
  sealed: Uint8Array;
  version: number;
  expiresAt: number;
}

type Operation = 'read' | 'write' | 'release' | 'remove';

const operations = new Set<Operation>(['read', 'write', 'release', 'remove']);
const recordKey = 'record';
const maxPruneAfterMs = 400 * 86_400_000;
const hardMaxRecordBytes = 1_048_576;
const maxKeyLength = 512;
const keyHeader = 'x-context-key';
const expectedHeader = 'x-context-expected';
const versionHeader = 'x-context-version';
const pruneHeader = 'x-context-prune-after';
const limitHeader = 'x-context-max-bytes';

function storeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const validKey = (key: unknown): key is string => typeof key === 'string' && key.length > 0 && key.length <= maxKeyLength && !/[\u0000-\u001f\u007f]/.test(key);
const validExpected = (value: unknown): value is number | null => value === null || (Number.isSafeInteger(value) && (value as number) >= 0);

function parseExpected(raw: string | null): number | null | undefined {
  if (raw === 'null') return null;
  if (raw === null || !/^(?:0|[1-9][0-9]{0,15})$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function boundedInteger(raw: string | null, max: number): number | undefined {
  if (raw === null || !/^[1-9][0-9]{0,15}$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value <= max ? value : undefined;
}

/**
 * The Durable Object class that holds one sealed context. Export it from the Worker that hosts it and bind it as a
 * Durable Object namespace; the store reaches it only through `durableObjectContextStore`. Each object keeps the key
 * it was created for and refuses a request naming another one. Writes compare the version under the object's input
 * gate: between reading and writing the record only storage calls are awaited, so no other request interleaves.
 */
export class ContextStoreObject {
  readonly #storage: ContextObjectStorage;

  constructor(state: ContextObjectState, _env?: unknown) {
    this.#storage = state.storage;
  }

  async fetch(request: Request): Promise<Response> {
    // Everything that is not a storage call happens before the record is read.
    const operation = new URL(request.url).pathname.slice(1) as Operation;
    const rawKey = request.headers.get(keyHeader);
    let key: string | undefined;
    try {
      key = rawKey === null ? undefined : decodeURIComponent(rawKey);
    } catch {
      key = undefined;
    }
    if (request.method !== 'POST' || !operations.has(operation) || !validKey(key)) return new Response(null, { status: 400 });
    const expected = parseExpected(request.headers.get(expectedHeader));
    let write: { sealed: Uint8Array; pruneAfter: number } | undefined;
    if (operation === 'write') {
      const pruneAfter = boundedInteger(request.headers.get(pruneHeader), maxPruneAfterMs);
      const limit = boundedInteger(request.headers.get(limitHeader), hardMaxRecordBytes);
      if (expected === undefined || pruneAfter === undefined || limit === undefined) return new Response(null, { status: 400 });
      // A declared length over the limit is refused before the body is read.
      if (Number(request.headers.get('content-length') ?? 0) > limit) return new Response(null, { status: 413 });
      const sealed = new Uint8Array(await request.arrayBuffer());
      if (sealed.byteLength === 0) return new Response(null, { status: 400 });
      if (sealed.byteLength > limit) return new Response(null, { status: 413 });
      write = { sealed, pruneAfter };
    } else if (operation === 'release' && expected === undefined) {
      return new Response(null, { status: 400 });
    }

    // From here on only storage calls are awaited.
    const stored = (await this.#storage.get(recordKey)) as ContextRecord | undefined;
    if (stored && stored.key !== key) return new Response(null, { status: 403 });
    const now = Date.now();
    const live = stored && stored.expiresAt > now ? stored : undefined;
    if (stored && !live) await this.#clear();
    const current = live ? live.version : null;

    switch (operation) {
      case 'read':
        if (!live) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(live.sealed), { status: 200, headers: { [versionHeader]: String(live.version), 'content-type': 'application/octet-stream' } });
      case 'write': {
        if (current !== expected) return new Response(null, { status: 409 });
        const record: ContextRecord = { key, sealed: write!.sealed, version: (current ?? 0) + 1, expiresAt: now + write!.pruneAfter };
        await this.#storage.put(recordKey, record);
        await this.#storage.setAlarm(record.expiresAt);
        return new Response(null, { status: 200, headers: { [versionHeader]: String(record.version) } });
      }
      case 'release':
        // Removes the record only when it holds the expected version; an absent record matches null.
        if (current !== expected) return new Response(null, { status: 409 });
        if (live) await this.#clear();
        return new Response(null, { status: 204 });
      case 'remove':
        if (live) await this.#clear();
        return new Response(null, { status: 204 });
    }
  }

  /** Deletes the record once it has not been written for the prune period. */
  async alarm(): Promise<void> {
    const stored = (await this.#storage.get(recordKey)) as ContextRecord | undefined;
    if (!stored || stored.expiresAt <= Date.now()) await this.#clear();
    else await this.#storage.setAlarm(stored.expiresAt);
  }

  async #clear(): Promise<void> {
    await this.#storage.deleteAlarm();
    await this.#storage.deleteAll();
  }
}

const isNamespace = (value: unknown): value is ContextObjectNamespace =>
  !!value && typeof (value as ContextObjectNamespace).idFromName === 'function' && typeof (value as ContextObjectNamespace).get === 'function';

/**
 * A ContextStore on the Durable Object namespace that binds `ContextStoreObject`, shared by every Worker instance.
 * Give it the binding, or a function that returns it (`() => env.CONTEXT_STORE`): a build that imports the module has no
 * binding. The function is called at each use and never at creation; without a namespace the call fails with
 * `ESTOREBINDING`, which the context layer logs and answers with 503 `Bff.ContextUnavailable`.
 * Each record name has its own object (`idFromName`), so reads and writes of one browser are strongly consistent and
 * a write that names a stale version loses with `false`. A rotation creates the new record, then removes the old one
 * only if it still holds the expected version; when that loses, the new record is removed again. A rotation that
 * fails between the two steps leaves a record under a name no browser leads to, deleted at its prune time. When the
 * removal of the old record has an unknown outcome (it throws after the object may have applied it), the rotation
 * throws and the browser keeps the old id; if the removal did apply, the next request finds no record and starts a
 * new context, a sign-out. There is no automatic recovery: an absent old record cannot tell a rotation from a
 * concurrent removal. Bind the class with SQLite storage (`new_sqlite_classes`); the key-value storage backend limits
 * a stored value to 128 KiB, below a record at the default `maxRecordBytes`.
 */
export function durableObjectContextStore(namespace: ContextObjectNamespace | (() => ContextObjectNamespace | undefined), options: DurableObjectContextStoreOptions = {}): ContextStore {
  // A namespace may be callable itself: what has `idFromName` is one.
  const late = typeof namespace === 'function' && typeof (namespace as Partial<ContextObjectNamespace>).idFromName !== 'function' ? (namespace as () => unknown) : undefined;
  if (!late && !isNamespace(namespace)) throw new TypeError('durableObjectContextStore needs the Durable Object namespace binding of ContextStoreObject, or a function that returns it.');
  // Asked at each use and never kept: nothing of one request reaches another.
  const bound = (): ContextObjectNamespace => {
    if (!late) return namespace as ContextObjectNamespace;
    let found: unknown;
    try {
      found = late();
    } catch {
      found = undefined;
    }
    if (!isNamespace(found)) throw storeError('ESTOREBINDING', 'The function given to durableObjectContextStore returned no Durable Object namespace: the binding is missing.');
    return found;
  };
  const pruneAfter = options.pruneAfterMs ?? 31 * 86_400_000;
  const maxBytes = options.maxRecordBytes ?? 131_072;
  if (!Number.isSafeInteger(pruneAfter) || pruneAfter < 1 || pruneAfter > maxPruneAfterMs) throw new TypeError('pruneAfterMs must be a whole number of milliseconds, at most 400 days.');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > hardMaxRecordBytes) throw new TypeError(`maxRecordBytes must be a whole number from 1 to ${hardMaxRecordBytes}.`);

  async function call(key: string, operation: Operation, init: { expected?: number | null; sealed?: Uint8Array } = {}): Promise<Response> {
    if (!validKey(key)) throw new TypeError('A context store key is 1 to 512 characters without control characters.');
    const headers = new Headers({ [keyHeader]: encodeURIComponent(key) });
    if (init.expected !== undefined) headers.set(expectedHeader, String(init.expected));
    if (init.sealed) {
      headers.set(pruneHeader, String(Math.min(pruneAfter, Math.ceil(recordLifetimes.get(init.sealed) ?? pruneAfter))));
      headers.set(limitHeader, String(maxBytes));
    }
    const objects = bound();
    const stub = objects.get(objects.idFromName(key) as never);
    const response = await stub.fetch(`https://context-store/${operation}`, { method: 'POST', headers, body: init.sealed && new Uint8Array(init.sealed) });
    if (response.status === 403) throw storeError('ESTOREKEY', 'The context object holds another key.');
    if (response.status === 413) throw storeError('ESTORETOOLARGE', 'The sealed context is larger than the object accepts.');
    if (response.status >= 500 || response.status === 400) throw storeError('ESTOREUNAVAILABLE', `The context object answered ${response.status}.`);
    return response;
  }

  function checked(sealed: Uint8Array, expected: number | null) {
    if (!(sealed instanceof Uint8Array) || sealed.byteLength === 0) throw new TypeError('A sealed context is a non-empty Uint8Array.');
    if (sealed.byteLength > maxBytes) throw storeError('ESTORETOOLARGE', `The sealed context is larger than ${maxBytes} bytes.`);
    if (!validExpected(expected)) throw new TypeError('The expected version is null or a whole number.');
  }

  async function write(key: string, sealed: Uint8Array, expected: number | null): Promise<number | false> {
    const response = await call(key, 'write', { expected, sealed });
    if (response.status === 409) return false;
    const version = Number(response.headers.get(versionHeader));
    if (response.status !== 200 || !Number.isSafeInteger(version) || version < 1) throw storeError('ESTOREUNAVAILABLE', 'The context object answered without a version.');
    return version;
  }

  async function release(key: string, expected: number | null): Promise<boolean> {
    const response = await call(key, 'release', { expected });
    if (response.status === 409) return false;
    if (response.status !== 204) throw storeError('ESTOREUNAVAILABLE', `The context object answered ${response.status}.`);
    return true;
  }

  return Object.freeze({
    async read(name: string): Promise<StoredContext | null> {
      const response = await call(name, 'read');
      if (response.status === 404) return null;
      const version = Number(response.headers.get(versionHeader));
      if (response.status !== 200 || !Number.isSafeInteger(version) || version < 1) throw storeError('ESTOREUNAVAILABLE', 'The context object answered without a version.');
      return { sealed: new Uint8Array(await response.arrayBuffer()), version };
    },
    async write(name: string, sealed: Uint8Array, expectedVersion: number | null) {
      checked(sealed, expectedVersion);
      return write(name, sealed, expectedVersion);
    },
    async rotate(fromName: string, toName: string, sealed: Uint8Array, expectedVersion: number | null) {
      checked(sealed, expectedVersion);
      if (fromName === toName) return false;
      if ((await write(toName, sealed, null)) === false) return false;
      if (await release(fromName, expectedVersion)) return 1;
      // Another writer got to the old record first: the new one is withdrawn. A failed withdrawal leaves a record
      // under a name no browser leads to, which its alarm deletes.
      await release(toName, 1).catch(() => undefined);
      return false;
    },
    async remove(name: string) {
      const response = await call(name, 'remove');
      if (response.status !== 204) throw storeError('ESTOREUNAVAILABLE', `The context object answered ${response.status}.`);
    },
  });
}
