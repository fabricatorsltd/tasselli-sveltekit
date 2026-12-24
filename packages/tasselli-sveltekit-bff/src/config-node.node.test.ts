/// <reference types="node" />
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, test } from 'vitest';
import { bffConfigFromBindings, BffConfigurationError, type BffConfig } from './config.ts';
import { bffConfigFromEnv } from './config-node.ts';
import { requestEvent } from './testing.ts';

const names = ['TEST_KIT_PUBLIC_ORIGIN', 'TEST_KIT_BACKEND_ORIGIN', 'TEST_KIT_BFF_SECRET', 'TEST_KIT_BFF_SECRET_FILE', 'TEST_KIT_SUPPORTED_LOCALES', 'TEST_KIT_DEFAULT_LOCALE'];

afterEach(() => {
  for (const name of names) delete process.env[name];
});

test('process.env is read on every request with the configured prefix', () => {
  const config = bffConfigFromEnv({ envPrefix: 'TEST_KIT_' });
  assert.throws(() => config(requestEvent()), BffConfigurationError);
  Object.assign(process.env, {
    TEST_KIT_PUBLIC_ORIGIN: 'https://app.example',
    TEST_KIT_BACKEND_ORIGIN: 'https://api.example',
    TEST_KIT_BFF_SECRET: 'n'.repeat(32),
    TEST_KIT_SUPPORTED_LOCALES: 'en',
    TEST_KIT_DEFAULT_LOCALE: 'en',
  });
  assert.strictEqual(config(requestEvent()).publicOrigin, 'https://app.example', 'a later change is seen');
});

test('an explicit env replaces process.env', () => {
  const config = bffConfigFromEnv({
    env: {
      APP_PUBLIC_ORIGIN: 'https://app.example',
      APP_BACKEND_ORIGIN: 'https://api.example',
      APP_BFF_SECRET: 'e'.repeat(32),
    },
    defaults: { locales: 'en,de', baseLocale: 'de' },
  });
  assert.strictEqual(config(requestEvent()).presentation.baseLocale, 'de');
});
const directory = mkdtempSync(join(tmpdir(), 'kit-config-node-'));
let written = 0;
function file(content: string | Uint8Array) {
  const path = join(directory, `secret-${++written}`);
  writeFileSync(path, content);
  return path;
}
const base = { APP_PUBLIC_ORIGIN: 'https://app.example', APP_BACKEND_ORIGIN: 'https://api.example' };
const defaults = { locales: 'en', baseLocale: 'en' };
const store = { APP_STATE_DIRECTORY: '/var/lib/app', APP_SINGLE_NODE: 'true' };
function issues(config: BffConfig): readonly string[] {
  try {
    config(requestEvent());
  } catch (error) {
    assert.instanceOf(error, BffConfigurationError);
    return (error as BffConfigurationError).issues;
  }
  return [];
}

test('without secretFiles a _FILE variable has no meaning, set beside the secret or beside a default', () => {
  const path = file('f'.repeat(32));
  const exported = { ...base, APP_BFF_SECRET: 'v'.repeat(32), APP_BFF_SECRET_FILE: path };
  assert.strictEqual(bffConfigFromEnv({ env: exported, defaults })(requestEvent()).bffSecret, 'v'.repeat(32));
  const env = { ...base, APP_BFF_SECRET_FILE: path };
  assert.strictEqual(bffConfigFromEnv({ env, defaults: { ...defaults, bffSecret: 'd'.repeat(32) } })(requestEvent()).bffSecret, 'd'.repeat(32));
  assert.deepEqual(issues(bffConfigFromEnv({ env, defaults })), ['APP_BFF_SECRET must be 32 to 4096 characters, not counting surrounding spaces']);
});

test('each secret can come from a file, without one trailing newline and nothing else', () => {
  const config = bffConfigFromEnv({
    secretFiles: true,
    env: { ...base, ...store, APP_BFF_SECRET_FILE: file(`${'b'.repeat(32)}\n`), APP_TRACE_SECRET_FILE: file(`${'t'.repeat(32)}\r\n`), APP_STATE_KEY_FILE: file('k'.repeat(43)) },
    defaults,
    sealedContext: true,
  });
  const settings = config(requestEvent());
  assert.strictEqual(settings.bffSecret, 'b'.repeat(32));
  assert.strictEqual(settings.traceSecret, 't'.repeat(32));
  assert.strictEqual(settings.store!.key, 'k'.repeat(43));
  const kept = bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET_FILE: file(` ${'b'.repeat(32)} \n\n`) }, defaults });
  assert.strictEqual(kept(requestEvent()).bffSecret, ` ${'b'.repeat(32)} \n`);
});

test('a value from a file passes the same checks as one from its variable', () => {
  const env = { ...base, ...store, APP_BFF_SECRET_FILE: file('short\n'), APP_STATE_KEY_FILE: file(`${'k'.repeat(43)}\n\n`) };
  assert.deepEqual(issues(bffConfigFromEnv({ secretFiles: true, env, defaults, sealedContext: true })), [
    'APP_BFF_SECRET must be 32 to 4096 characters, not counting surrounding spaces',
    'APP_STATE_KEY must be 32 bytes in unpadded base64url',
  ]);
});

test('a secret and its file set together are refused, and an empty variable counts as unset', () => {
  const secret = 'v'.repeat(32);
  const path = file('f'.repeat(32));
  assert.deepEqual(issues(bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET: secret, APP_BFF_SECRET_FILE: path }, defaults })), ['APP_BFF_SECRET and APP_BFF_SECRET_FILE are both set']);
  assert.strictEqual(bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET: '', APP_BFF_SECRET_FILE: path }, defaults })(requestEvent()).bffSecret, 'f'.repeat(32));
  assert.strictEqual(bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET: secret, APP_BFF_SECRET_FILE: '' }, defaults })(requestEvent()).bffSecret, secret);
});

test('a file that cannot be used is named by its variable, never by its path or content, and no default replaces it', () => {
  const secret = 's3cret'.repeat(8);
  for (const [path, issue] of [
    [join(directory, 'missing'), 'names a file that cannot be read (ENOENT)'],
    [directory, 'names a file that cannot be read (EISDIR)'],
    // The secret itself where its path belongs.
    [secret, 'names a file that cannot be read (ENOENT)'],
    [file(''), 'names an empty file'],
    [file('\n'), 'names an empty file'],
    [file(new Uint8Array(32).fill(0xff)), 'names a file that is not UTF-8 text'],
  ] as const) {
    const config = bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET: 'b'.repeat(32), APP_TRACE_SECRET_FILE: path }, defaults: { ...defaults, traceSecret: 'd'.repeat(32) } });
    assert.deepEqual(issues(config), [`APP_TRACE_SECRET_FILE ${issue}`]);
  }
});

test('a file is read once, when the configuration is made', () => {
  const path = file('1'.repeat(32));
  const missing = join(directory, 'later');
  const config = bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET_FILE: path }, defaults });
  const failed = bffConfigFromEnv({ secretFiles: true, env: { ...base, APP_BFF_SECRET_FILE: missing }, defaults });
  writeFileSync(path, '2'.repeat(32));
  writeFileSync(missing, '2'.repeat(32));
  assert.strictEqual(config(requestEvent()).bffSecret, '1'.repeat(32));
  rmSync(path);
  assert.strictEqual(config(requestEvent()).bffSecret, '1'.repeat(32));
  assert.deepEqual(issues(failed), ['APP_BFF_SECRET_FILE names a file that cannot be read (ENOENT)']);
});

test('process.env names the file too, with the configured prefix', () => {
  Object.assign(process.env, { TEST_KIT_PUBLIC_ORIGIN: 'https://app.example', TEST_KIT_BACKEND_ORIGIN: 'https://api.example', TEST_KIT_BFF_SECRET_FILE: file('p'.repeat(32)) });
  assert.strictEqual(bffConfigFromEnv({ secretFiles: true, envPrefix: 'TEST_KIT_', defaults })(requestEvent()).bffSecret, 'p'.repeat(32));
});

test('only the secrets this configuration reads take a file, and bindings never do', () => {
  const missing = join(directory, 'missing');
  const env = { ...base, APP_BFF_SECRET: 'b'.repeat(32), APP_STATE_KEY_FILE: missing, APP_PUBLIC_ORIGIN_FILE: missing };
  assert.deepEqual(issues(bffConfigFromEnv({ secretFiles: true, env, defaults })), []);
  const bindings = bffConfigFromBindings({ bindings: () => ({ ...base, APP_BFF_SECRET_FILE: file('b'.repeat(32)) }), defaults });
  assert.deepEqual(issues(bindings), ['APP_BFF_SECRET must be 32 to 4096 characters, not counting surrounding spaces']);
});
