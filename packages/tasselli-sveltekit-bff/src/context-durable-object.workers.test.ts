// Runs only in workerd (scripts/workers-tests.mjs), against a real Durable Object namespace bound as CONTEXT_STORE.
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, namespacedStore } from './context.ts';
import { ContextStoreObject, durableObjectContextStore, type ContextObjectNamespace } from './context-durable-object.ts';
import { recordLifetimes } from '../../tasselli-bff/src/internal/record-lifetime.ts';
import { recordName } from '../../tasselli-bff/src/internal/record-name.ts';
import { requestEvent } from './testing.ts';

const namespace = () => (globalThis as { __kitWorkersEnv?: { CONTEXT_STORE: ContextObjectNamespace } }).__kitWorkersEnv!.CONTEXT_STORE;
const id = () => crypto.randomUUID().replaceAll('-', '').padEnd(43, 'x');
const bytes = (...values: number[]) => new Uint8Array(values);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code ?? (error instanceof TypeError ? 'TypeError' : String(error));
  }
  assert.fail('expected a refusal');
}

/** A request straight to the object of `name`, as only the store sends them. */
function direct(name: string, operation: string, headers: Record<string, string>, body?: Uint8Array) {
  const objects = namespace();
  return objects.get(objects.idFromName(name) as never).fetch(`https://context-store/${operation}`, { method: 'POST', headers, body: body && new Uint8Array(body) });
}

test('versions, rotation and removal follow the port rules', async () => {
  const store = durableObjectContextStore(namespace());
  const first = id();
  assert.isNull(await store.read(first));
  assert.strictEqual(await store.write(first, bytes(1, 2), 0), false, 'a new record must name null');
  assert.strictEqual(await store.write(first, bytes(1, 2), null), 1);
  assert.strictEqual(await store.write(first, bytes(3), null), false);
  assert.strictEqual(await store.write(first, bytes(3), 1), 2);
  assert.deepEqual(await store.read(first), { sealed: bytes(3), version: 2 });
  const next = id();
  assert.strictEqual(await store.rotate(first, next, bytes(4), 1), false, 'a stale version cannot rotate');
  assert.isNull(await store.read(next), 'a refused rotation leaves no new record');
  assert.strictEqual(await store.rotate(first, next, bytes(4), 2), 1);
  assert.isNull(await store.read(first));
  assert.deepEqual(await store.read(next), { sealed: bytes(4), version: 1 });
  const taken = id();
  await store.write(taken, bytes(9), null);
  assert.strictEqual(await store.rotate(next, taken, bytes(5), 1), false, 'the new id must not exist yet');
  assert.deepEqual(await store.read(next), { sealed: bytes(4), version: 1 }, 'the old record stays');
  assert.deepEqual(await store.read(taken), { sealed: bytes(9), version: 1 }, 'the existing record is untouched');
  const fresh = id();
  assert.strictEqual(await store.rotate(id(), fresh, bytes(6), null), 1, 'a context never stored rotates from null');
  await store.remove(next);
  await store.remove(next);
  assert.isNull(await store.read(next));
});

test('concurrent writers naming the same version: exactly one wins and its record is the one kept', async () => {
  const store = durableObjectContextStore(namespace());
  const key = id();
  const created = await Promise.all(Array.from({ length: 12 }, (_, index) => store.write(key, bytes(index + 1), null)));
  assert.lengthOf(created.filter((version) => version === 1), 1, 'one creation');
  const first = (await store.read(key))!;
  assert.deepEqual(first.sealed, bytes(created.indexOf(1) + 1));
  const results = await Promise.all(Array.from({ length: 16 }, (_, index) => store.write(key, bytes(100 + index), 1)));
  assert.deepEqual(results.filter((version) => version !== false), [2]);
  assert.deepEqual(await store.read(key), { sealed: bytes(100 + results.indexOf(2)), version: 2 });
});

test('concurrent rotations of one record: exactly one moves it, the others leave nothing behind', async () => {
  const store = durableObjectContextStore(namespace());
  const from = id();
  await store.write(from, bytes(1), null);
  const targets = Array.from({ length: 6 }, id);
  const results = await Promise.all(targets.map((to, index) => store.rotate(from, to, bytes(10 + index), 1)));
  assert.deepEqual(results.filter((version) => version !== false), [1]);
  const winner = results.indexOf(1);
  assert.isNull(await store.read(from));
  for (const [index, to] of targets.entries()) {
    if (index === winner) assert.deepEqual(await store.read(to), { sealed: bytes(10 + index), version: 1 });
    else assert.isNull(await store.read(to), 'a losing rotation withdraws its new record');
  }
});

test('a rotation racing a write: never both, and a losing rotation leaves no new record', async () => {
  const store = durableObjectContextStore(namespace());
  for (let round = 0; round < 6; round++) {
    const from = id();
    const to = id();
    await store.write(from, bytes(1), null);
    const [rotated, written] = await Promise.all([store.rotate(from, to, bytes(2), 1), store.write(from, bytes(3), 1)]);
    assert.isFalse(rotated !== false && written !== false, 'one of them must lose');
    if (rotated === false) assert.isNull(await store.read(to));
    else assert.isNull(await store.read(from));
  }
  // Both orders, forced: the race above may always land the same way.
  const [first, firstTo] = [id(), id()];
  await store.write(first, bytes(1), null);
  assert.strictEqual(await store.rotate(first, firstTo, bytes(2), 1), 1, 'the rotation lands first');
  assert.strictEqual(await store.write(first, bytes(3), 1), false, 'then the write names a record that moved');
  assert.isNull(await store.read(first));
  assert.deepEqual(await store.read(firstTo), { sealed: bytes(2), version: 1 });
  const [second, secondTo] = [id(), id()];
  await store.write(second, bytes(1), null);
  assert.strictEqual(await store.write(second, bytes(3), 1), 2, 'the write lands first');
  assert.strictEqual(await store.rotate(second, secondTo, bytes(2), 1), false, 'then the rotation names a stale version');
  assert.isNull(await store.read(secondTo));
  assert.deepEqual(await store.read(second), { sealed: bytes(3), version: 2 });
});

test('a record not written for the prune period reads as absent, and its alarm deletes the object storage', async () => {
  // A 4 s period with 1.6 s of slack on each side: on Windows the storage of a new object can take over 400 ms.
  const store = durableObjectContextStore(namespace(), { pruneAfterMs: 4000 });
  const pruned = id();
  await store.write(pruned, bytes(1), null);
  // The object refuses a foreign key while it holds a record; once the alarm cleared it, it holds none.
  assert.strictEqual((await direct(pruned, 'read', { 'x-context-key': 'someone-else' })).status, 403);

  const key = id();
  await store.write(key, bytes(1), null);
  assert.deepEqual(await store.read(key), { sealed: bytes(1), version: 1 });
  await sleep(2400);
  assert.strictEqual(await store.write(key, bytes(2), 1), 2, 'a write renews the period');
  await sleep(2400);
  assert.deepEqual(await store.read(key), { sealed: bytes(2), version: 2 }, 'still live after the renewal, past the first period');
  await sleep(2800);
  assert.isNull(await store.read(key), 'past the period it is gone for readers at once');
  assert.strictEqual(await store.write(key, bytes(3), null), 1, 'and may be created again');

  let status = 403;
  for (let attempt = 0; attempt < 120 && status === 403; attempt++) {
    await sleep(100);
    status = (await direct(pruned, 'read', { 'x-context-key': 'someone-else' })).status;
  }
  assert.strictEqual(status, 404, 'the alarm deleted the record without a read');
});

test('a record with a time of its own reads as absent after it, and its alarm deletes the object storage', async () => {
  const store = durableObjectContextStore(namespace());
  const short = (...values: number[]) => {
    const sealed = bytes(...values);
    recordLifetimes.set(sealed, 4000);
    return sealed;
  };
  const [key, renewed, from, moved] = [id(), id(), id(), id()];
  await store.write(key, short(1), null);
  await store.write(renewed, short(1), null);
  await store.write(renewed, bytes(2), 1);
  await store.write(from, bytes(1), null);
  assert.strictEqual(await store.rotate(from, moved, short(3), 1), 1);
  assert.deepEqual(await store.read(key), { sealed: bytes(1), version: 1 });
  // The object refuses a foreign key while it holds a record; once the alarm cleared it, it holds none.
  for (const name of [key, moved]) {
    let status = 403;
    for (let attempt = 0; attempt < 120 && status === 403; attempt++) {
      await sleep(100);
      status = (await direct(name, 'read', { 'x-context-key': 'someone-else' })).status;
    }
    assert.strictEqual(status, 404, 'the alarm deleted the record without a read');
  }
  assert.deepEqual(await store.read(renewed), { sealed: bytes(2), version: 2 }, 'a later write without one gets the time of the store');
});

test('size limits are enforced by the store and by the object; a refused write changes nothing', async () => {
  const store = durableObjectContextStore(namespace(), { maxRecordBytes: 1024 });
  const key = id();
  await store.write(key, new Uint8Array(1024).fill(7), null);
  assert.strictEqual(await code(store.write(key, new Uint8Array(1025), 1)), 'ESTORETOOLARGE');
  assert.strictEqual(await code(store.rotate(key, id(), new Uint8Array(1025), 1)), 'ESTORETOOLARGE');
  assert.deepEqual(await store.read(key), { sealed: new Uint8Array(1024).fill(7), version: 1 });
  assert.strictEqual(await code(store.write(key, new Uint8Array(0), 1)), 'TypeError');
  const headers = { 'x-context-key': key, 'x-context-expected': '1', 'x-context-prune-after': '60000' };
  assert.strictEqual((await direct(key, 'write', { ...headers, 'x-context-max-bytes': '16' }, new Uint8Array(17))).status, 413);
  assert.strictEqual((await direct(key, 'write', { ...headers, 'x-context-max-bytes': '1048577' }, new Uint8Array(8))).status, 400, 'the hard cap cannot be raised');
  assert.strictEqual((await direct(key, 'write', { ...headers, 'x-context-max-bytes': '16', 'x-context-prune-after': String(401 * 86_400_000) }, new Uint8Array(8))).status, 400);
  assert.deepEqual(await store.read(key), { sealed: new Uint8Array(1024).fill(7), version: 1 });
  for (const options of [{ maxRecordBytes: 0 }, { maxRecordBytes: 1_048_577 }, { pruneAfterMs: 0 }, { pruneAfterMs: 1.5 }, { pruneAfterMs: 401 * 86_400_000 }]) {
    assert.throws(() => durableObjectContextStore(namespace(), options), TypeError);
  }
  assert.throws(() => durableObjectContextStore({} as ContextObjectNamespace), TypeError);
  assert.strictEqual(await code(store.read('')), 'TypeError');
  assert.strictEqual(await code(store.read('a'.repeat(513))), 'TypeError');
  assert.strictEqual(await code(store.read('line\nbreak')), 'TypeError');
});

test('no record leaks across keys: an object answers only for its own key, and namespaces stay apart', async () => {
  const store = durableObjectContextStore(namespace());
  const [a, b] = [id(), id()];
  await store.write(a, bytes(1), null);
  await store.write(b, bytes(2), null);
  assert.deepEqual((await store.read(a))?.sealed, bytes(1));
  assert.deepEqual((await store.read(b))?.sealed, bytes(2));
  for (const operation of ['read', 'remove']) assert.strictEqual((await direct(a, operation, { 'x-context-key': b })).status, 403);
  const overwrite = { 'x-context-key': b, 'x-context-expected': '1', 'x-context-prune-after': '60000', 'x-context-max-bytes': '16' };
  assert.strictEqual((await direct(a, 'write', overwrite, bytes(9))).status, 403);
  assert.strictEqual((await direct(a, 'release', { 'x-context-key': b, 'x-context-expected': '1' })).status, 403);
  assert.deepEqual(await store.read(a), { sealed: bytes(1), version: 1 }, 'nothing changed under the foreign key');
  for (const [operation, headers] of [['read', {}], ['unknown', { 'x-context-key': a }], ['release', { 'x-context-key': a }]] as const) {
    assert.strictEqual((await direct(a, operation, headers)).status, 400);
  }
  const one = namespacedStore(store, 'one');
  const two = namespacedStore(store, 'two');
  const browser = id();
  await one.write(browser, bytes(11), null);
  assert.isNull(await two.read(browser));
  await two.write(browser, bytes(22), null);
  assert.deepEqual(await one.read(browser), { sealed: bytes(11), version: 1 });
  assert.isNull(await store.read(browser), 'the bare id is a third record');
});

test('the context layer runs on the shared store: a new browser is stored, read back and rotated', async () => {
  const config = defineBffConfig(
    () => ({ publicOrigin: 'https://app.example', backendBinding: 'BACKEND', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateKey: 'q'.padEnd(43, '01234') }),
    { sealedContext: true, contextStore: 'shared' },
  );
  const store = durableObjectContextStore(namespace());
  const layer = createContextLayer<string | null>({ config, store, product: { initial: () => null, validate: (value) => (typeof value === 'string' || value === null ? value : undefined) } });
  const first = requestEvent();
  await layer.withContext(first, async (context) => {
    context.product = 'kept';
  });
  const browser = first.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
  assert.isNull(await store.read(browser), 'no object is named after the id');
  assert.strictEqual((await store.read(await recordName(browser)))?.version, 1);
  const second = requestEvent({ cookies: { '__Host-app-context': browser } });
  await layer.withContext(second, async (context) => {
    assert.strictEqual(context.product, 'kept');
    layer.rotateContext(second, context);
  });
  const rotated = second.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
  assert.notStrictEqual(rotated, browser);
  assert.isNull(await store.read(await recordName(browser)), 'the old record is gone');
  assert.strictEqual((await store.read(await recordName(rotated)))?.version, 1);
  const copied = requestEvent({ cookies: { '__Host-app-context': await recordName(rotated) } });
  assert.isNull(await layer.withContext(copied, async (context) => context.product), 'the name of an object opens nothing');
  assert.strictEqual(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': rotated } }), async (context) => context.product), 'kept');
});

test('a function that returns the namespace is called at each use, never at creation', async () => {
  let calls = 0;
  let bound: ContextObjectNamespace | undefined;
  const store = durableObjectContextStore(() => {
    calls++;
    return bound;
  });
  const layer = createContextLayer({
    config: defineBffConfig(
      () => ({ publicOrigin: 'https://app.example', backendBinding: 'BACKEND', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateKey: 'q'.padEnd(43, '01234') }),
      { sealedContext: true, contextStore: 'shared' },
    ),
    store,
  });
  assert.strictEqual(calls, 0);
  const name = id();
  const logs: string[] = [];
  const original = console.error;
  console.error = (line: string) => void logs.push(line);
  try {
    assert.strictEqual(await code(store.read(name)), 'ESTOREBINDING');
    assert.strictEqual(await code(layer.withContext(requestEvent({ cookies: { '__Host-app-context': name } }), async () => undefined)), 'Bff.ContextUnavailable');
  } finally {
    console.error = original;
  }
  assert.match(logs.join('\n'), /Context read failed: ESTOREBINDING/);

  bound = namespace();
  assert.strictEqual(await store.write(name, bytes(1), null), 1, 'the binding appeared after the creation');
  const before = calls;
  assert.deepEqual(await store.read(name), { sealed: bytes(1), version: 1 });
  assert.strictEqual(calls, before + 1);
  bound = undefined;
  assert.strictEqual(await code(store.read(name)), 'ESTOREBINDING', 'no namespace is kept from an earlier use');
});

test('a late binding that throws or is no namespace is a missing one; a callable namespace is a namespace', async () => {
  const missing = () => {
    throw new Error('no env');
  };
  for (const late of [missing, () => null, () => ({}), async () => namespace()]) assert.strictEqual(await code(durableObjectContextStore(late as never).read(id())), 'ESTOREBINDING');
  const objects = namespace();
  const callable = Object.assign(() => assert.fail('a namespace is never called'), { idFromName: (name: string) => objects.idFromName(name), get: (key: never) => objects.get(key) });
  assert.isNull(await durableObjectContextStore(callable as never).read(id()));
  assert.throws(() => durableObjectContextStore(undefined as never), TypeError);
  assert.throws(() => durableObjectContextStore((() => undefined) as never, { pruneAfterMs: 0 }), /pruneAfterMs/);
});

test('the object keeps its record under the storage key of before, and nothing else', async () => {
  // The binding shows no storage of its objects, so this object gets one that can be listed.
  const entries = new Map<string, unknown>();
  const object = new ContextStoreObject({
    storage: {
      get: async (key) => entries.get(key),
      put: async (key, value) => void entries.set(key, value),
      deleteAll: async () => entries.clear(),
      setAlarm: async () => undefined,
      deleteAlarm: async () => undefined,
    },
  });
  const store = durableObjectContextStore({ idFromName: (name) => name, get: () => ({ fetch: (input, init) => object.fetch(new Request(input, init)) }) });
  assert.strictEqual(await store.write(id(), bytes(1), null), 1);
  assert.deepEqual([...entries.keys()], ['record'], 'another key loses every record stored before a deploy');
});
