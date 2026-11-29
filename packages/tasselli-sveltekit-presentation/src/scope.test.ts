import { assert, test } from 'vitest';
import { createScopedCache, LifecycleLease, OwnerChangedError, reconcileLostSave } from './scope.ts';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};

test('a lease makes work of an older generation, an unmount or an inactive lease stale', () => {
  const lease = new LifecycleLease();
  assert.isUndefined(lease.begin(), 'nothing runs before activation');
  lease.activate();
  const first = lease.begin();
  const second = lease.begin();
  assert.isFalse(lease.current(first));
  assert.isTrue(lease.current(second));
  lease.dispose();
  assert.isFalse(lease.current(second));
  assert.isUndefined(lease.begin());
});

test('the cache serves one owner: an owner switch while a read is pending discards it, and nothing is kept without an owner', async () => {
  let clock = 0;
  const cache = createScopedCache({ now: () => clock, enabled: true });
  let calls = 0;
  assert.deepEqual(await cache.load('countries', 1, async () => (calls++, ['it']), 60_000), { value: ['it'], fromCache: false });
  assert.strictEqual(cache.size, 0, 'no owner, no cache');

  cache.setOwner({ userId: 'u-1', scope: ['tenant-1', 'company-1'] });
  await cache.load('countries', 1, async () => (calls++, ['it']), 60_000);
  assert.isTrue((await cache.load('countries', 1, async () => (calls++, ['x']), 60_000)).fromCache);
  assert.strictEqual(calls, 2);

  const slow = deferred<string[]>();
  const pending = cache.load('vat', 1, () => slow.promise, 60_000);
  cache.setOwner({ userId: 'u-2', scope: ['tenant-1', 'company-1'] });
  slow.resolve(['old owner']);
  let failure: unknown;
  try {
    await pending;
  } catch (error) {
    failure = error;
  }
  assert.instanceOf(failure, OwnerChangedError, 'the previous owner\'s answer never reaches the caller');
  assert.strictEqual(cache.size, 0, 'nor the next owner\'s cache');
  assert.isFalse((await cache.load('countries', 1, async () => ['u2'], 60_000)).fromCache, 'u-1 entries are gone');

  // Stale entries answer at once and refresh in the background; a failed refresh keeps the last good value.
  clock += 61_000;
  const stale = await cache.load('countries', 1, async () => {
    throw new Error('offline');
  }, 60_000);
  assert.deepEqual([stale.value, stale.fromCache], [['u2'], true]);
  await stale.refreshing!.catch(() => undefined);
  assert.deepEqual((await cache.load('countries', 1, async () => ['later'], 60_000)).value, ['u2']);
  assert.isFalse((await cache.load('countries', 2, async () => ['v2'], 60_000)).fromCache, 'a new version is a new key');
});

test('invalidating a scope drops only its entries, and a read in flight under it does not refill', async () => {
  const cache = createScopedCache({ enabled: true });
  cache.setOwner({ userId: 'u-1' });
  await cache.load('roles', 1, async () => 'a', 60_000, ['t1', 'c1']);
  await cache.load('roles', 1, async () => 'b', 60_000, ['t1', 'c2']);
  await cache.load('roles', 1, async () => 'x', 60_000, ['t1', 'c10']);
  const slow = deferred<string>();
  const pending = cache.load('labels', 1, () => slow.promise, 60_000, ['t1', 'c1']);
  cache.invalidate(['t1', 'c1']);
  slow.resolve('late');
  await pending;
  assert.isFalse((await cache.load('roles', 1, async () => 'a2', 60_000, ['t1', 'c1'])).fromCache);
  assert.isTrue((await cache.load('roles', 1, async () => 'nope', 60_000, ['t1', 'c2'])).fromCache, 'another company keeps its entries');
  assert.isTrue((await cache.load('roles', 1, async () => 'nope', 60_000, ['t1', 'c10'])).fromCache, 'a scope that only shares a prefix of text is untouched');
  assert.isFalse((await cache.load('labels', 1, async () => 'fresh', 60_000, ['t1', 'c1'])).fromCache, 'the read in flight did not refill');
  cache.invalidate();
  assert.strictEqual(cache.size, 0);
  assert.throws(() => cache.setOwner({ userId: 'u-1', scope: [''] }), TypeError);
});

test('a server process keeps nothing by default', async () => {
  const cache = createScopedCache();
  cache.setOwner({ userId: 'u-1' });
  await cache.load('countries', 1, async () => 1, 60_000);
  assert.strictEqual(cache.size, 0);
});

test('a lost save is settled from a fresh read without sending a different payload', () => {
  const same = (left: { a: number }, right: { a: number }) => left.a === right.a;
  const sent = { baseRevision: 4, values: { a: 1 } };
  assert.strictEqual(reconcileLostSave(sent, { revision: 5, values: { a: 1 } }, same), 'saved');
  assert.strictEqual(reconcileLostSave(sent, { revision: 4, values: { a: 0 } }, same), 'not-applied');
  assert.strictEqual(reconcileLostSave(sent, { revision: 6, values: { a: 2 } }, same), 'conflict');
  assert.strictEqual(reconcileLostSave(sent, { revision: 3, values: { a: 1 } }, same), 'conflict');
  assert.strictEqual(reconcileLostSave(sent, { revision: Number.NaN, values: { a: 1 } }, same), 'conflict');
});

test('a background refresh that outlives its owner rejects instead of answering, also without a cache', async () => {
  let clock = 0;
  const cache = createScopedCache({ now: () => clock, enabled: true });
  cache.setOwner({ userId: 'u-1' });
  await cache.load('labels', 1, async () => 'a', 1_000);
  clock += 2_000;
  const slow = deferred<string>();
  const stale = await cache.load('labels', 1, () => slow.promise, 1_000);
  cache.setOwner({ userId: 'u-2' });
  slow.resolve('u-1 refreshed');
  let refreshed: unknown;
  await stale.refreshing!.catch((error: unknown) => (refreshed = error));
  assert.instanceOf(refreshed, OwnerChangedError);

  const server = createScopedCache({ enabled: false });
  server.setOwner({ userId: 'u-1' });
  const answer = deferred<string>();
  const read = server.load('labels', 1, () => answer.promise, 1_000);
  server.setOwner({ userId: 'u-2' });
  answer.resolve('u-1');
  let uncached: unknown;
  await read.catch((error: unknown) => (uncached = error));
  assert.instanceOf(uncached, OwnerChangedError);
});
