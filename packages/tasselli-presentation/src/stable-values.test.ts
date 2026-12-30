// Names a deployed page and its next version share: a rename loses what the browser holds, or splits two tabs or a page
// and its server. Written out here on purpose, never imported.
import { assert, test } from 'vitest';
import { createAccessibilityStorage } from './accessibility.ts';
import { createClient } from './client.ts';
import { chosenLocale, localeSwitchKey, syncLocaleCookie } from './locale.ts';
import { definePref, writePref } from './prefs.ts';
import { realtimeConnectionOptions } from './realtime-client.ts';

function store() {
  const values = new Map<string, string>();
  return {
    values,
    storage: {
      get length() {
        return values.size;
      },
      key: (index: number) => [...values.keys()][index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    },
  };
}

test('the keys of the accessibility preferences in browser storage', () => {
  const { storage, values } = store();
  const kept = createAccessibilityStorage(storage);
  const owner = { userId: '0f8fad5b-d9cb-469f-a165-70867728950e', sessionId: 's1' };
  kept.saveDevice({});
  kept.saveDeviceCopyChoice(owner, true);
  kept.saveAccountSourceChoice(owner);
  assert.deepEqual([...values.keys()], ['tasselli.a11y.device.v1', 'tasselli.a11y.device-copy.v1', 'tasselli.a11y.account-source.v1']);
  assert.deepEqual(kept.keys, {
    device: 'tasselli.a11y.device.v1',
    account: 'tasselli.a11y.account.v1',
    draft: 'tasselli.a11y.draft.v1',
    deviceCopy: 'tasselli.a11y.device-copy.v1',
    accountSource: 'tasselli.a11y.account-source.v1',
  });
});

test('the key and the shape of a device preference in browser storage', () => {
  const { storage, values } = store();
  const parse = (value: unknown) => (typeof value === 'string' ? value : undefined);
  writePref(definePref({ name: 'density', version: 2, scope: 'device', fallback: '', parse }), 'compact', undefined, storage);
  writePref(definePref({ name: 'columns', version: 1, scope: 'user', fallback: '', parse }), 'all', 'ada', storage);
  assert.deepEqual([...values], [
    ['prefs:density:v2', '{"value":"compact"}'],
    ['prefs:columns:v1', '{"owner":"ada","value":"all"}'],
  ]);
});

test('the locale cookies and the key of a locale switch', () => {
  const written: string[] = [];
  const jar = { get: () => undefined, set: (name: string) => void written.push(name), delete: () => {} };
  syncLocaleCookie(jar, 'de', { locales: ['de'] });
  assert.deepEqual(written, ['PARAGLIDE_LOCALE', 'app-locale-source']);
  const read: string[] = [];
  chosenLocale({ get: (name: string) => (read.push(name), 'de') }, { locales: ['de'] });
  assert.deepEqual([...new Set(read)], ['PARAGLIDE_LOCALE', 'app-locale-source']);
  assert.equal(localeSwitchKey('s1', 'de'), 'kit.locale-switch:s1:de');
});

test('the name of the Web Lock the tabs prepare a realtime connection under', async () => {
  const names: string[] = [];
  const options = realtimeConnectionOptions('notices', {
    prepare: async () => ({ expiresAt: null }),
    locks: { request: (name, callback) => (names.push(name), callback()) },
  });
  await options.accessTokenFactory();
  assert.deepEqual(names, ['tasselli-realtime-prepare']);
});

test('the paths, the headers and the person key of the browser client', async () => {
  const calls: { url: string; headers: string[] }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: Object.keys(init.headers as Record<string, string>) });
    return Response.json({ status: 'anonymous', csrf: 'c' });
  }) as unknown as typeof globalThis.fetch;
  const client = createClient({ fetch });
  await client.state();
  await client.operation('/projects/delete', {}, { confirmable: true });
  assert.equal(calls[0]!.url, '/api/state');
  assert.deepEqual(calls.at(-1), { url: '/api/projects/delete', headers: ['Accept', 'Content-Type', 'X-App-CSRF', 'X-App-Request-ID', 'X-App-Action-Expected'] });
  assert.isObject((client as unknown as Record<symbol, unknown>)[Symbol.for('fabricatorsltd.tasselli-sveltekit-presentation.person')]);
});
