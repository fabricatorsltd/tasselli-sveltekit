import { assert, test } from 'vitest';
import { linkPageHeaders as fromCeremonies } from './ceremonies.ts';
import { base64UrlToken, buildLink, linkPageHeaders, tasselliLinkToken } from './links.ts';

const token = `${'s'.repeat(22)}.${'t'.repeat(43)}`;
const settings = { publicOrigin: 'https://app.example' };

test('buildLink puts the token in the fragment of a local path on the configured origin', () => {
  assert.strictEqual(buildLink(settings, '/confirm-email', token), `https://app.example/confirm-email#token=${token}`);
  assert.strictEqual(buildLink(settings, '/registration/complete', 'a'.repeat(43), { parameter: 'code' }), `https://app.example/registration/complete#code=${'a'.repeat(43)}`);
});

test('buildLink refuses an origin, a path, a token or a parameter that could send the link elsewhere or need encoding', () => {
  const bad: [string, () => unknown][] = [
    ['http origin', () => buildLink({ publicOrigin: 'http://app.example' }, '/x', token)],
    ['origin with a path', () => buildLink({ publicOrigin: 'https://app.example/base' }, '/x', token)],
    ['not a URL', () => buildLink({ publicOrigin: 'app.example' }, '/x', token)],
    ['relative path', () => buildLink(settings, 'x', token)],
    ['protocol-relative path', () => buildLink(settings, '//evil.example/x', token)],
    ['backslash', () => buildLink(settings, '/\\evil.example', token)],
    ['query in the path', () => buildLink(settings, '/x?token=1', token)],
    ['fragment in the path', () => buildLink(settings, '/x#a', token)],
    ['empty token', () => buildLink(settings, '/x', '')],
    ['token that needs encoding', () => buildLink(settings, '/x', 'a b&c=d')],
    ['upper-case parameter', () => buildLink(settings, '/x', token, { parameter: 'Token' })],
  ];
  for (const [label, build] of bad) assert.throws(build, TypeError, undefined, label);
});

test('the token patterns and the page headers', () => {
  assert.isTrue(tasselliLinkToken.test(token));
  assert.isFalse(tasselliLinkToken.test(`${token}x`));
  assert.isFalse(tasselliLinkToken.test(token.replace('.', '_')));
  assert.isTrue(base64UrlToken(43).test('A'.repeat(42) + '-'));
  assert.isFalse(base64UrlToken(43).test('A'.repeat(42) + '='));
  assert.throws(() => base64UrlToken(8), TypeError);
  assert.strictEqual(fromCeremonies, linkPageHeaders, '/ceremonies keeps exporting the same headers');
  assert.isTrue(Object.isFrozen(linkPageHeaders));
});
