import { assert, test } from 'vitest';
import { apple, defineProvider, google, localProvider, microsoft, providerRegistry, type Provider } from './providers.ts';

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

test('a local provider is an explicit opt-in that accepts only its own loopback origin', () => {
  const local = localProvider({ id: 'synthetic', origin: 'http://127.0.0.1:5556', allowLoopback: true });
  const registry = providerRegistry([google(), local]);
  assert.deepEqual([...registry.origins], ['http://127.0.0.1:5556', 'https://accounts.google.com']);
  assert.strictEqual(registry.redirect('synthetic', 'http://127.0.0.1:5556/authorize?x=1'), 'http://127.0.0.1:5556/authorize?x=1');
  for (const url of ['http://127.0.0.1:5557/authorize', 'https://127.0.0.1:5556/authorize', 'http://localhost:5556/authorize', 'http://u:p@127.0.0.1:5556/a', 'https://accounts.google.com/auth']) {
    assert.throws(() => registry.redirect('synthetic', url), Error, undefined, url);
  }
  // The normal policy is unchanged: a loopback or non-default port URL for a normal provider is refused.
  for (const url of ['http://127.0.0.1:5556/authorize', 'https://accounts.google.com:5556/auth']) assert.throws(() => registry.redirect('google', url), Error, undefined, url);
  for (const origin of ['https://idp.example', 'http://10.0.0.1:80', 'http://127.0.0.1:99999', 'http://127.0.0.1:5556/path', 'http://127.0.0.2']) {
    assert.throws(() => localProvider({ id: 'synthetic', origin, allowLoopback: true }), TypeError, undefined, origin);
  }
  assert.throws(() => localProvider({ id: 'synthetic', origin: 'http://127.0.0.1:5556', allowLoopback: false as unknown as true }), TypeError);
  assert.deepEqual(localProvider({ id: 'local', origin: 'https://[::1]', allowLoopback: true }).localOrigin, 'https://[::1]');
});

test('the registry fails closed on a provider-shaped object whose local origin is not a loopback origin', () => {
  for (const localOrigin of ['http://idp.example', 'https://accounts.google.com', 'http://127.0.0.1:5556/path', 'http://127.0.0.1:99999', 'javascript:alert(1)', 42]) {
    const forged = { id: 'forged', authorizeHosts: ['idp.example'], localOrigin } as unknown as Provider;
    assert.throws(() => providerRegistry([forged]), TypeError, undefined, String(localOrigin));
  }
  const spread = { ...google(), localOrigin: 'http://accounts.google.com' } as Provider;
  assert.throws(() => providerRegistry([spread]), TypeError, undefined, 'a spread built-in cannot turn plain HTTP on');
  assert.deepEqual([...providerRegistry([localProvider({ id: 'synthetic', origin: 'http://localhost:5556', allowLoopback: true })]).origins], ['http://localhost:5556']);
});
