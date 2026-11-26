import { assert, test } from 'vitest';
import { clearUserPrefs, definePref, prefKey, readPref, writePref, type PrefStore } from './prefs.ts';

function memory(): PrefStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

const density = definePref<'compact' | 'roomy'>({
  name: 'table-density',
  version: 1,
  scope: 'device',
  fallback: 'roomy',
  parse: (value) => (value === 'compact' || value === 'roomy' ? value : undefined),
});
const lastTab = definePref<string>({ name: 'last-tab', version: 2, scope: 'user', fallback: 'overview', parse: (value) => (typeof value === 'string' ? value : undefined) });

test('keys carry the name and the version', () => {
  assert.strictEqual(prefKey(density), 'prefs:table-density:v1');
  assert.strictEqual(prefKey(lastTab), 'prefs:last-tab:v2');
});

test('a device value is read for anyone; a missing, malformed or invalid one reads as the fallback', () => {
  const store = memory();
  assert.strictEqual(readPref(density, undefined, store), 'roomy');
  assert.isTrue(writePref(density, 'compact', undefined, store));
  assert.strictEqual(readPref(density, undefined, store), 'compact');
  assert.strictEqual(readPref(density, 'anyone', store), 'compact');
  store.values.set('prefs:table-density:v1', '{"value":"huge"}');
  assert.strictEqual(readPref(density, undefined, store), 'roomy');
  for (const raw of ['{broken', 'null', '5', '"x"', '{}']) {
    store.values.set('prefs:table-density:v1', raw);
    assert.strictEqual(readPref(density, undefined, store), 'roomy', raw);
  }
});

test('a user value is stored with its owner and read back only for that owner', () => {
  const store = memory();
  assert.isFalse(writePref(lastTab, 'billing', undefined, store), 'no owner, no write');
  assert.isTrue(writePref(lastTab, 'billing', '0f8fad5b-d9cb-469f-a165-70867728950e', store));
  assert.strictEqual(store.values.get('prefs:last-tab:v2'), '{"owner":"0f8fad5b-d9cb-469f-a165-70867728950e","value":"billing"}');
  assert.strictEqual(readPref(lastTab, '0f8fad5b-d9cb-469f-a165-70867728950e', store), 'billing');
  assert.strictEqual(readPref(lastTab, '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', store), 'overview');
  assert.strictEqual(readPref(lastTab, undefined, store), 'overview');
});

test('sign-out removes every version of every user preference and keeps the device ones', () => {
  const store = memory();
  writePref(density, 'compact', undefined, store);
  writePref(lastTab, 'billing', '0f8fad5b-d9cb-469f-a165-70867728950e', store);
  store.values.set('prefs:last-tab:v1', '{"owner":"0f8fad5b-d9cb-469f-a165-70867728950e","value":"old"}');
  store.values.set('prefs:last-tab:vx', 'not a version');
  store.values.set('prefs:last-tabs:v1', 'another preference');
  store.values.set('unrelated', 'x');
  clearUserPrefs([density, lastTab], store);
  assert.deepEqual([...store.values.keys()].sort(), ['prefs:last-tab:vx', 'prefs:last-tabs:v1', 'prefs:table-density:v1', 'unrelated']);
  clearUserPrefs([density], store);
  assert.lengthOf([...store.values.keys()], 4, 'no user preference listed, nothing removed');
});

test('missing or failing storage never throws', () => {
  const broken: PrefStore = {
    getItem: () => { throw new Error('blocked'); },
    setItem: () => { throw new Error('full'); },
    removeItem: () => { throw new Error('blocked'); },
    key: () => { throw new Error('blocked'); },
    get length(): number { throw new Error('blocked'); },
  };
  assert.strictEqual(readPref(density, undefined, broken), 'roomy');
  assert.isFalse(writePref(density, 'compact', undefined, broken));
  clearUserPrefs([lastTab], broken);
  assert.strictEqual(readPref(density, undefined, null), 'roomy', 'no storage in this runtime');
  assert.isFalse(writePref(density, 'compact', undefined, null));
  clearUserPrefs([lastTab], null);
});

test('a spec is checked where it is declared', () => {
  const spec = { version: 1, scope: 'device' as const, fallback: 0, parse: () => 0 };
  for (const name of ['', 'Upper', 'has space', 'a:b', '1x', 'x'.repeat(65)]) assert.throws(() => definePref({ ...spec, name }), TypeError);
  for (const version of [0, -1, 1.5, Number.NaN]) assert.throws(() => definePref({ ...spec, name: 'ok', version }), TypeError);
  assert.throws(() => definePref({ ...spec, name: 'ok', scope: 'global' as never }), TypeError);
  assert.isTrue(Object.isFrozen(definePref({ ...spec, name: 'ok' })));
});
