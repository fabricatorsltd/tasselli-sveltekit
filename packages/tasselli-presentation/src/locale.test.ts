import { assert, test } from 'vitest';
import { chosenLocale, localeCookieDefaults, localeSwitchKey, localeToApply, syncLocaleCookie, type LocaleCookies } from './locale.ts';

const locales = ['en', 'de'];

function jar(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  const writes: string[] = [];
  const cookies: LocaleCookies = {
    get: (name) => values.get(name),
    set: (name, value, options) => {
      writes.push(`set ${name}=${value} ${JSON.stringify(options)}`);
      values.set(name, value);
    },
    delete: (name) => {
      writes.push(`delete ${name}`);
      values.delete(name);
    },
  };
  return { cookies, values, writes };
}

test('the saved preference wins; otherwise only a device choice counts', () => {
  assert.strictEqual(chosenLocale(jar({ PARAGLIDE_LOCALE: 'en' }).cookies, { locales, preferred: 'de' }), 'de');
  assert.strictEqual(chosenLocale(jar({ PARAGLIDE_LOCALE: 'en' }).cookies, { locales, preferred: 'fr' }), 'en', 'an unserved preference is skipped');
  assert.strictEqual(chosenLocale(jar({ PARAGLIDE_LOCALE: 'en' }).cookies, { locales }), 'en');
  assert.strictEqual(chosenLocale(jar({ PARAGLIDE_LOCALE: 'en', 'app-locale-source': 'en' }).cookies, { locales }), undefined, 'written from an account');
  assert.strictEqual(chosenLocale(jar({ PARAGLIDE_LOCALE: 'fr' }).cookies, { locales }), undefined);
  assert.strictEqual(chosenLocale(undefined, { locales }), undefined);
  assert.strictEqual(chosenLocale(jar({ ui: 'de' }).cookies, { locales, localeCookie: 'ui' }), 'de', 'cookie names are options');
});

test('a saved preference overwrites a stale UI cookie, marks it and switches the current render', () => {
  const { cookies, values, writes } = jar({ PARAGLIDE_LOCALE: 'en' });
  const applied: string[] = [];
  syncLocaleCookie(cookies, 'de', { locales, apply: (locale) => applied.push(locale) });
  assert.strictEqual(values.get('PARAGLIDE_LOCALE'), 'de');
  assert.strictEqual(values.get('app-locale-source'), 'de');
  assert.deepEqual(applied, ['de']);
  assert.include(writes[0], '"path":"/"');
  assert.include(writes[0], '"secure":true');
  assert.include(writes[0], '"httpOnly":false', 'the client runtime reads the UI cookie');
  assert.include(writes[0], `"maxAge":${localeCookieDefaults.maxAge}`);
  const plainHttp = jar();
  syncLocaleCookie(plainHttp.cookies, 'de', { locales, secure: false });
  assert.include(plainHttp.writes[0], '"secure":false', 'a development host may drop Secure');
  writes.length = 0;
  syncLocaleCookie(cookies, 'de', { locales });
  assert.deepEqual(writes, [], 'already aligned: no Set-Cookie');
});

test('without a saved preference, only a cookie the server wrote is removed', () => {
  const written = jar({ PARAGLIDE_LOCALE: 'de', 'app-locale-source': 'de' });
  syncLocaleCookie(written.cookies, null, { locales });
  assert.deepEqual([...written.values.keys()], []);
  const changed = jar({ PARAGLIDE_LOCALE: 'en', 'app-locale-source': 'de' });
  syncLocaleCookie(changed.cookies, null, { locales });
  assert.deepEqual(Object.fromEntries(changed.values), { PARAGLIDE_LOCALE: 'en' }, 'a later device choice stays');
  const device = jar({ PARAGLIDE_LOCALE: 'en' });
  syncLocaleCookie(device.cookies, 'fr', { locales });
  assert.deepEqual(device.writes, [], 'an unserved preference never overwrites a device choice');
  const unknown = jar({ PARAGLIDE_LOCALE: 'de', 'app-locale-source': 'de' });
  syncLocaleCookie(unknown.cookies, undefined, { locales });
  assert.deepEqual(unknown.writes, [], 'an unknown preference changes nothing');
});

test('a response that already started does not throw', () => {
  const cookies: LocaleCookies = {
    get: () => undefined,
    set: () => {
      throw new Error('headers sent');
    },
    delete: () => undefined,
  };
  assert.doesNotThrow(() => syncLocaleCookie(cookies, 'de', { locales }));
});

test('a page switches to the saved language once: only an allowed, different, untried locale', () => {
  assert.strictEqual(localeToApply('en', 'de', locales, false), 'en');
  assert.strictEqual(localeToApply('en', 'en', locales, false), undefined, 'already rendered in it');
  assert.strictEqual(localeToApply('en', 'de', locales, true), undefined, 'tried once for this session: no reload loop');
  for (const preferred of [null, undefined, 'fr']) assert.strictEqual(localeToApply(preferred, 'de', locales, false), undefined);
  assert.notStrictEqual(localeSwitchKey('s1', 'en'), localeSwitchKey('s2', 'en'));
  assert.notStrictEqual(localeSwitchKey('s1', 'en'), localeSwitchKey('s1', 'de'));
  assert.strictEqual(localeSwitchKey('s1', 'en', 'app.switch'), 'app.switch:s1:en');
});
