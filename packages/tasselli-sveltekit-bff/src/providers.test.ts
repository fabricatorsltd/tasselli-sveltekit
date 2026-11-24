import { assert, test } from 'vitest';
import { apple, defineProvider, google, microsoft, providerRegistry } from './providers.ts';

test('built-in providers and their authorization hosts', () => {
  assert.deepEqual(google(), { id: 'google', authorizeHosts: ['accounts.google.com'] });
  assert.deepEqual(microsoft(), { id: 'microsoft', authorizeHosts: ['login.microsoftonline.com'] });
  assert.deepEqual(apple(), { id: 'apple', authorizeHosts: ['appleid.apple.com'] });
});

test('one registry feeds ids, trusted origins and redirect validation', () => {
  const registry = providerRegistry([google(), microsoft(), defineProvider({ id: 'acme-sso', authorizeHosts: ['sso.acme.example'] })]);
  assert.deepEqual([...registry.ids], ['google', 'microsoft', 'acme-sso']);
  assert.deepEqual([...registry.origins], ['https://accounts.google.com', 'https://login.microsoftonline.com', 'https://sso.acme.example']);
  assert.strictEqual(registry.get('google')?.id, 'google');
  assert.strictEqual(registry.redirect('google', 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x'), 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x');
  for (const [id, url] of [
    ['google', 'http://accounts.google.com/auth'],
    ['google', 'https://accounts.google.com.evil.example/auth'],
    ['google', 'https://login.microsoftonline.com/auth'],
    ['google', 'https://user:pass@accounts.google.com/auth'],
    ['google', 'https://accounts.google.com:8443/auth'],
    ['google', 'not a url'],
    ['apple', 'https://appleid.apple.com/auth'],
  ] as const) {
    assert.throws(() => registry.redirect(id, url), Error, undefined, `${id} ${url}`);
  }
});

test('invalid providers and duplicates throw', () => {
  for (const provider of [
    { id: 'Google', authorizeHosts: ['accounts.google.com'] },
    { id: 'x', authorizeHosts: [] },
    { id: 'x', authorizeHosts: ['localhost'] },
    { id: 'x', authorizeHosts: ['https://x.example'] },
    { id: 'x', authorizeHosts: ['X.example'] },
  ]) {
    assert.throws(() => defineProvider(provider), TypeError, undefined, JSON.stringify(provider));
  }
  assert.throws(() => providerRegistry([google(), google()]), TypeError);
});
