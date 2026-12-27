import { assert, test } from 'vitest';
import { BffConfigurationError, bffConfigFromBindings, defineBffConfig, type BffConfig, type BindingsConfigOptions } from './config.ts';
import { requestEvent } from './testing.ts';

const valid = {
  APP_PUBLIC_ORIGIN: 'https://app.example',
  APP_BACKEND_ORIGIN: 'https://api.example',
  APP_BFF_SECRET: 'b'.padEnd(32, '01234'),
  APP_SUPPORTED_LOCALES: 'en, de',
  APP_DEFAULT_LOCALE: 'en',
};

// The tests carry the bindings on event.platform; hosts pass their own reader.
const fromBindings = (options: Partial<BindingsConfigOptions> = {}) =>
  bffConfigFromBindings({ bindings: (event) => (event.platform as { env?: unknown } | undefined)?.env, ...options });

const onPlatform = (env: Record<string, unknown> | undefined) => requestEvent({ platform: (env === undefined ? undefined : { env }) as App.Platform });

function issues(config: BffConfig, env: Record<string, unknown> | undefined): string[] {
  try {
    config(onPlatform(env));
  } catch (error) {
    assert.instanceOf(error, BffConfigurationError);
    const failure = error as BffConfigurationError;
    assert.strictEqual(failure.code, 'Bff.InvalidConfiguration');
    assert.strictEqual(failure.status, 503);
    return [...failure.issues];
  }
  return [];
}

test('platform bindings with the default APP_ prefix produce frozen settings with Kit defaults', () => {
  const settings = fromBindings()(onPlatform(valid));
  assert.strictEqual(settings.publicOrigin, 'https://app.example');
  assert.deepEqual({ ...settings.backend }, { kind: 'origin', origin: 'https://api.example' });
  assert.strictEqual(settings.traceSecret, undefined);
  assert.deepEqual([...settings.presentation.locales], ['en', 'de']);
  assert.strictEqual(settings.presentation.defaultTimeZone, 'UTC');
  assert.strictEqual(settings.presentation.timeZones, undefined);
  assert.deepEqual([...settings.providers], []);
  assert.strictEqual(settings.store, undefined, 'store variables are not read without sealedContext');
  assert.isTrue(Object.isFrozen(settings) && Object.isFrozen(settings.presentation));
});

test('a secret no header can carry is refused by name, never quoted; one that ends with a line break stays valid', () => {
  for (const split of ['\n', '\r\n', '\0']) {
    const secret = `first-half-of-the-secret${split}second-half-of-the-secret`;
    const found = issues(fromBindings(), { ...valid, APP_BFF_SECRET: secret, APP_TRACE_SECRET: `t${secret}` });
    assert.deepEqual(found.map((issue) => issue.split(' ')[0]), ['APP_BFF_SECRET', 'APP_TRACE_SECRET']);
    assert.match(found[0]!, /must be text a request header can carry/);
    assert.notMatch(found.join('\n'), /half-of/);
  }
  for (const secret of ['b'.padEnd(32, '01234') + '\n', ` ${'b'.padEnd(32, '01234')}\r\n`, 'b'.padEnd(32, '01234') + ' and \u00e9\t!']) {
    assert.deepEqual(issues(fromBindings(), { ...valid, APP_BFF_SECRET: secret, APP_TRACE_SECRET: 't'.padEnd(32, '01234') + '\n' }), []);
  }
});

test('the same values validate once: every request gets the same settings object', () => {
  const config = fromBindings();
  const first = config(onPlatform(valid));
  assert.strictEqual(config(onPlatform({ ...valid })), first);
  assert.strictEqual(config(onPlatform(valid)).presentation, first.presentation, 'stable for presentationFor caching');
  assert.notStrictEqual(config(onPlatform({ ...valid, APP_DEFAULT_TIMEZONE: 'Europe/Berlin' })), first);
});

test('the bindings reader runs per request and needs no event.platform', () => {
  let bindings: Record<string, unknown> = valid;
  const config = fromBindings({ bindings: () => bindings });
  assert.strictEqual(config(requestEvent()).publicOrigin, 'https://app.example', 'no event.platform needed');
  bindings = { ...valid, APP_BFF_SECRET: 'short' };
  assert.throws(() => config(requestEvent()), BffConfigurationError);
  assert.throws(() => fromBindings({ bindings: () => 'not an object' })(requestEvent()), BffConfigurationError);
});

test('the prefix is an option and is validated', () => {
  const env = Object.fromEntries(Object.entries(valid).map(([name, value]) => [name.replace('APP_', 'SHOP_'), value]));
  assert.strictEqual(fromBindings({ envPrefix: 'SHOP_' })(onPlatform(env)).publicOrigin, 'https://app.example');
  for (const envPrefix of ['app_', 'APP', '', '1_']) assert.throws(() => fromBindings({ envPrefix }), TypeError);
  assert.throws(() => bffConfigFromBindings({} as BindingsConfigOptions), TypeError, /bindings must be a function/);
});

test('defaults fill values the source does not set; the source wins', () => {
  const { APP_SUPPORTED_LOCALES: _locales, APP_DEFAULT_LOCALE: _base, ...rest } = valid;
  const config = fromBindings({ defaults: { locales: ['en', 'fr'], baseLocale: 'fr', defaultTimeZone: 'Europe/Paris' } });
  const settings = config(onPlatform(rest));
  assert.deepEqual([...settings.presentation.locales], ['en', 'fr']);
  assert.strictEqual(settings.presentation.baseLocale, 'fr');
  assert.strictEqual(settings.presentation.defaultTimeZone, 'Europe/Paris');
  assert.strictEqual(config(onPlatform({ ...rest, APP_DEFAULT_TIMEZONE: 'Asia/Tokyo' })).presentation.defaultTimeZone, 'Asia/Tokyo');
});

test('invalid values fail closed, name the variable and never echo a value', () => {
  const config = fromBindings();
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ APP_PUBLIC_ORIGIN: 'http://app.example' }, /APP_PUBLIC_ORIGIN must be an HTTPS origin/],
    [{ APP_PUBLIC_ORIGIN: 'https://app.example/' }, /APP_PUBLIC_ORIGIN/],
    [{ APP_BACKEND_ORIGIN: 'https://user:pass@api.example' }, /APP_BACKEND_ORIGIN/],
    [{ APP_BACKEND_ORIGIN: 'https://app.example' }, /must differ/],
    [{ APP_BFF_SECRET: 'short-secret' }, /APP_BFF_SECRET must be 32 to 4096/],
    [{ APP_BFF_SECRET: ' '.repeat(40) }, /APP_BFF_SECRET must be 32 to 4096/],
    [{ APP_TRACE_SECRET: 'b'.padEnd(32, '01234') }, /APP_TRACE_SECRET must differ from APP_BFF_SECRET/],
    [{ APP_TRACE_SECRET: 't'.repeat(4097) }, /APP_TRACE_SECRET must be 32 to 4096/],
    [{ APP_SUPPORTED_LOCALES: undefined }, /APP_SUPPORTED_LOCALES must list at least one locale/],
    [{ APP_DEFAULT_LOCALE: 'fr' }, /APP_DEFAULT_LOCALE must be one of/],
    [{ APP_DEFAULT_LOCALE: undefined }, /APP_DEFAULT_LOCALE is required/],
    [{ APP_DEFAULT_TIMEZONE: 'Mars/Olympus' }, /APP_DEFAULT_TIMEZONE/],
    [{ APP_SUPPORTED_TIMEZONES: 'UTC,Mars/Olympus' }, /APP_SUPPORTED_TIMEZONES/],
    [{ APP_SUPPORTED_TIMEZONES: 'Europe/Berlin' }, /APP_DEFAULT_TIMEZONE must be one of APP_SUPPORTED_TIMEZONES/],
    [{ APP_PROVIDERS: 'Google' }, /APP_PROVIDERS must be a list of provider ids/],
    [{ APP_PROVIDERS: 'google,google' }, /duplicates/],
    [{ APP_PUBLIC_ORIGIN: 42 }, /APP_PUBLIC_ORIGIN/],
    [{ APP_SUPPORTED_LOCALES: { en: true } }, /APP_SUPPORTED_LOCALES must be a list/],
  ];
  for (const [change, expected] of cases) {
    const found = issues(config, { ...valid, ...change });
    assert.isTrue(found.some((issue) => expected.test(issue)), `${expected}: ${found.join(' | ')}`);
    const text = found.join(' ');
    for (const value of Object.values(change)) {
      if (typeof value === 'string' && value.length > 3) assert.notInclude(text, value, 'a value is echoed');
    }
  }
  assert.isTrue(issues(config, undefined).length > 0, 'no platform env at all');
});

test('known providers turn an unregistered id into a configuration error', () => {
  const config = fromBindings({ knownProviders: ['google', 'microsoft'] });
  assert.deepEqual([...config(onPlatform({ ...valid, APP_PROVIDERS: 'google' })).providers], ['google']);
  assert.match(issues(config, { ...valid, APP_PROVIDERS: 'google,okta' }).join(), /did not register/);
});

test('with sealedContext the store variables are required and validated', () => {
  const config = fromBindings({ sealedContext: true });
  const store = { APP_STATE_DIRECTORY: '/var/lib/app', APP_STATE_KEY: 'k'.padEnd(43, '01234'), APP_SINGLE_NODE: 'true' };
  const settings = config(onPlatform({ ...valid, ...store }));
  assert.deepEqual({ ...settings.store }, { kind: 'file', directory: '/var/lib/app', key: 'k'.padEnd(43, '01234'), contextCookie: '__Host-app-context', singleNode: true });
  assert.strictEqual(config(onPlatform({ ...valid, ...store, APP_CONTEXT_COOKIE: '__Host-shop' })).store?.contextCookie, '__Host-shop');
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ APP_STATE_DIRECTORY: 'relative/dir' }, /APP_STATE_DIRECTORY must be an absolute path/],
    [{ APP_STATE_KEY: 'k'.repeat(42) }, /APP_STATE_KEY/],
    [{ APP_STATE_KEY: `${'k'.repeat(42)}=` }, /APP_STATE_KEY/],
    [{ APP_CONTEXT_COOKIE: 'app-context' }, /APP_CONTEXT_COOKIE must be a valid __Host- cookie name/],
    [{ APP_CONTEXT_COOKIE: '__Host-a;b' }, /APP_CONTEXT_COOKIE/],
    [{ APP_SINGLE_NODE: 'false' }, /APP_SINGLE_NODE must be true/],
  ];
  for (const [change, expected] of cases) {
    assert.match(issues(config, { ...valid, ...store, ...change }).join(' | '), expected);
  }
});

test('a shared store needs no directory and no single-node flag; the file store still fails closed without them', () => {
  const key = { APP_STATE_KEY: 'k'.padEnd(43, '01234') };
  const shared = fromBindings({ sealedContext: true, contextStore: 'shared' });
  assert.deepEqual({ ...shared(onPlatform({ ...valid, ...key })).store }, { kind: 'shared', key: 'k'.padEnd(43, '01234'), contextCookie: '__Host-app-context' });
  const ignored = shared(onPlatform({ ...valid, ...key, APP_STATE_DIRECTORY: 'relative', APP_SINGLE_NODE: 'false' })).store;
  assert.strictEqual(ignored?.kind, 'shared', 'the file store variables are not read for a shared store');
  assert.match(issues(shared, { ...valid, APP_STATE_KEY: 'short' }).join(' | '), /APP_STATE_KEY/, 'the key is still required');
  const file = fromBindings({ sealedContext: true });
  const found = issues(file, { ...valid, ...key }).join(' | ');
  assert.match(found, /APP_STATE_DIRECTORY must be an absolute path/);
  assert.match(found, /APP_SINGLE_NODE must be true/);
  assert.strictEqual(fromBindings({ sealedContext: true, contextStore: 'file' })(onPlatform({ ...valid, ...key, APP_STATE_DIRECTORY: '/s', APP_SINGLE_NODE: 'true' })).store?.kind, 'file');
  assert.throws(() => fromBindings({ contextStore: 'shared' }), TypeError, /sealedContext/);
  assert.throws(() => fromBindings({ sealedContext: true, contextStore: 'redis' as 'shared' }), TypeError);
});

test('a secret of a few repeated characters is refused, and so is a state key that is one of the other two', () => {
  const config = fromBindings({ sealedContext: true, contextStore: 'shared' });
  const good = { ...valid, APP_STATE_KEY: 'k'.padEnd(43, '01234') };
  assert.deepEqual(issues(config, good), []);
  const few = 'must be random: it has fewer than 5 different characters';
  for (const pattern of ['x', 'ab', '1234']) {
    assert.deepEqual(issues(config, { ...good, APP_BFF_SECRET: pattern.repeat(40) }), [`APP_BFF_SECRET ${few}`]);
    assert.deepEqual(issues(config, { ...good, APP_BFF_SECRET: ` ${pattern.repeat(40)}\n` }), [`APP_BFF_SECRET ${few}`], 'the spaces around it do not count');
    assert.deepEqual(issues(config, { ...good, APP_TRACE_SECRET: pattern.repeat(40) }), [`APP_TRACE_SECRET ${few}`]);
    assert.deepEqual(issues(config, { ...good, APP_STATE_KEY: pattern.repeat(43).slice(0, 43) }), [`APP_STATE_KEY ${few}`]);
  }
  assert.deepEqual(issues(config, { ...good, APP_BFF_SECRET: '12345'.repeat(7) }), []);
  for (const name of ['APP_BFF_SECRET', 'APP_TRACE_SECRET']) {
    assert.deepEqual(issues(config, { ...good, [name]: `${good.APP_STATE_KEY}\n` }), [`APP_STATE_KEY must differ from ${name}`]);
  }
});

test('the previous state key is optional, checked for its form alone, and read with the store only', () => {
  const env = { ...valid, APP_STATE_KEY: 'k'.padEnd(43, '01234') };
  const shared = fromBindings({ sealedContext: true, contextStore: 'shared' });
  assert.notProperty(shared(onPlatform(env)).store!, 'previousKey');
  assert.notProperty(shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: '' })).store!, 'previousKey');
  assert.notProperty(shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: env.APP_STATE_KEY })).store!, 'previousKey', 'the same key opens nothing more');
  // A key the other checks refuse is the one to move away from.
  const weak = 'o'.repeat(43);
  assert.strictEqual(shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: weak })).store!.previousKey, weak);
  assert.strictEqual(shared(onPlatform({ ...env, APP_BFF_SECRET: weak.replace('ooooo', '01234'), APP_STATE_KEY_PREVIOUS: weak.replace('ooooo', '01234') })).store!.previousKey, weak.replace('ooooo', '01234'));
  const file = fromBindings({ sealedContext: true });
  assert.strictEqual(file(onPlatform({ ...env, APP_STATE_DIRECTORY: '/s', APP_SINGLE_NODE: 'true', APP_STATE_KEY_PREVIOUS: weak })).store!.previousKey, weak);
  assert.deepEqual(issues(shared, { ...env, APP_STATE_KEY_PREVIOUS: 'short' }), ['APP_STATE_KEY_PREVIOUS must be 32 bytes in unpadded base64url']);
  assert.deepEqual(issues(fromBindings(), { ...valid, APP_STATE_KEY_PREVIOUS: 'short' }), []);
});

test('a backend binding replaces the backend origin; neither one fails closed', () => {
  const config = fromBindings();
  const { APP_BACKEND_ORIGIN: _origin, ...noOrigin } = valid;
  assert.deepEqual({ ...config(onPlatform({ ...noOrigin, APP_BACKEND_BINDING: 'BACKEND' })).backend }, { kind: 'binding', binding: 'BACKEND', origin: undefined });
  assert.deepEqual(
    { ...config(onPlatform({ ...noOrigin, APP_BACKEND_BINDING: 'BACKEND', APP_BACKEND_ORIGIN: 'http://api.internal' })).backend },
    { kind: 'binding', binding: 'BACKEND', origin: 'http://api.internal' },
    'through a binding the origin names the scheme and Host, so http is allowed',
  );
  assert.match(issues(config, noOrigin).join(' | '), /APP_BACKEND_ORIGIN must be an HTTPS origin .* or APP_BACKEND_BINDING must name a binding/);
  assert.match(issues(config, { ...noOrigin, APP_BACKEND_BINDING: '' }).join(' | '), /APP_BACKEND_ORIGIN/, 'an empty binding is absent');
  assert.match(issues(config, { ...valid, APP_BACKEND_ORIGIN: 'http://api.example' }).join(' | '), /APP_BACKEND_ORIGIN must be an HTTPS origin/, 'http without a binding still fails');
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ APP_BACKEND_BINDING: 'not-a-name' }, /APP_BACKEND_BINDING must be a binding name/],
    [{ APP_BACKEND_BINDING: 'B'.repeat(65) }, /APP_BACKEND_BINDING must be a binding name/],
    [{ APP_BACKEND_BINDING: { fetch: 'x' } }, /APP_BACKEND_BINDING must be a binding name/],
    [{ APP_BACKEND_BINDING: 'BACKEND', APP_BACKEND_ORIGIN: 'ftp://api.internal' }, /APP_BACKEND_ORIGIN must be an HTTP or HTTPS origin/],
    [{ APP_BACKEND_BINDING: 'BACKEND', APP_BACKEND_ORIGIN: 'https://api.internal/path' }, /APP_BACKEND_ORIGIN/],
    [{ APP_BACKEND_BINDING: 'BACKEND', APP_BACKEND_ORIGIN: 'https://user:pw@api.internal' }, /APP_BACKEND_ORIGIN/],
    [{ APP_BACKEND_BINDING: 'BACKEND', APP_BACKEND_ORIGIN: 'https://app.example' }, /must differ/],
  ];
  for (const [change, expected] of cases) assert.match(issues(config, { ...noOrigin, ...change }).join(' | '), expected);
});

test('defineBffConfig accepts any source, including arrays and booleans', () => {
  const config = defineBffConfig(() => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    traceSecret: 't'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    timeZones: ['UTC', 'Europe/Berlin'],
    providers: ['google'],
  }));
  const settings = config(requestEvent());
  assert.strictEqual(settings.traceSecret, 't'.padEnd(40, '01234'));
  assert.deepEqual([...(settings.presentation.timeZones ?? [])], ['UTC', 'Europe/Berlin']);
  for (const read of [() => ({ publicOrigin: 1n }), () => undefined, () => null, () => { throw new Error('vault down'); }]) {
    assert.throws(() => defineBffConfig(read as () => object)(requestEvent()), BffConfigurationError);
  }
});

test('an invalid configuration keeps failing on every request, with a fresh error each time', () => {
  const config = fromBindings();
  const env = { ...valid, APP_BFF_SECRET: 'x' };
  const errors: unknown[] = [];
  for (let i = 0; i < 2; i++) {
    try {
      config(onPlatform(env));
    } catch (error) {
      errors.push(error);
    }
  }
  assert.strictEqual(errors.length, 2);
  assert.instanceOf(errors[0], BffConfigurationError);
  assert.notStrictEqual(errors[0], errors[1]);
});

test('an empty list is treated as absent', () => {
  const settings = fromBindings()(onPlatform({ ...valid, APP_SUPPORTED_TIMEZONES: ' , ', APP_PROVIDERS: '' }));
  assert.strictEqual(settings.presentation.timeZones, undefined);
  assert.deepEqual([...settings.providers], []);
});

test('forwardPublicOrigin is on for true alone, and only with a backend binding', () => {
  const config = fromBindings();
  const bound = { ...valid, APP_BACKEND_BINDING: 'BACKEND' };
  for (const on of [true, 'true']) assert.strictEqual(config(onPlatform({ ...bound, APP_FORWARD_PUBLIC_ORIGIN: on })).forwardPublicOrigin, true);
  for (const off of [undefined, '', false, 'false']) {
    assert.notProperty(config(onPlatform({ ...bound, APP_FORWARD_PUBLIC_ORIGIN: off })), 'forwardPublicOrigin');
    assert.deepEqual(issues(config, { ...valid, APP_FORWARD_PUBLIC_ORIGIN: off }), []);
  }
  for (const wrong of ['1', 'yes', 'TRUE', 1, null]) assert.deepEqual(issues(config, { ...bound, APP_FORWARD_PUBLIC_ORIGIN: wrong }), ['APP_FORWARD_PUBLIC_ORIGIN must be true or false']);
  assert.deepEqual(issues(config, { ...valid, APP_FORWARD_PUBLIC_ORIGIN: 'true' }), ['APP_FORWARD_PUBLIC_ORIGIN needs APP_BACKEND_BINDING'], 'on the network the backend has an address of its own');
});

test('a previous state key is named in the log once, and never its value', () => {
  const original = console.warn;
  const logged: string[] = [];
  console.warn = (message: string) => void logged.push(message);
  try {
    const env = { ...valid, APP_STATE_KEY: 'k'.padEnd(43, '01234') };
    const previous = 'o'.padEnd(43, '56789');
    const shared = fromBindings({ sealedContext: true, contextStore: 'shared' });
    shared(onPlatform(env));
    shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: env.APP_STATE_KEY }));
    assert.deepEqual(logged, []);
    shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: previous }));
    shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: previous }));
    shared(onPlatform({ ...env, APP_STATE_KEY_PREVIOUS: previous, APP_DEFAULT_LOCALE: 'de' }));
    assert.strictEqual(logged.length, 1);
    assert.match(logged[0]!, /^\[config\] APP_STATE_KEY_PREVIOUS is set: /);
    assert.notInclude(logged[0]!, previous);
  } finally {
    console.warn = original;
  }
});
