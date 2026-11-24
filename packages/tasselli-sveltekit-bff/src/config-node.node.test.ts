/// <reference types="node" />
import { afterEach, assert, test } from 'vitest';
import { BffConfigurationError } from './config.ts';
import { bffConfigFromEnv } from './config-node.ts';
import { requestEvent } from './testing.ts';

const names = ['TEST_KIT_PUBLIC_ORIGIN', 'TEST_KIT_BACKEND_ORIGIN', 'TEST_KIT_BFF_SECRET', 'TEST_KIT_SUPPORTED_LOCALES', 'TEST_KIT_DEFAULT_LOCALE'];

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