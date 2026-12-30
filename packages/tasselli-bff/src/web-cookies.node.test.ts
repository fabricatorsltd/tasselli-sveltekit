import { createRequire } from 'node:module';
import { assert, test } from 'vitest';
import type { BffCookieOptions } from './event.ts';
import { requestCookies } from './internal/cookies.ts';

// The lines and the reading of cookies next to those of the `cookie` package, which SvelteKit uses.
const { parseCookie, stringifySetCookie } = createRequire(createRequire(import.meta.url).resolve('@sveltejs/kit/package.json'))('cookie') as {
  parseCookie(header: string): Record<string, string>;
  stringifySetCookie(cookie: object, options?: object): string;
};
const defaults = { httpOnly: true, path: '/', sameSite: 'lax', secure: true };
const jar = (cookie = '', path = '/') => requestCookies(new Request('https://app.example', { headers: { cookie } }), new URL(path, 'https://app.example'));

test('a line is the one SvelteKit writes', () => {
  const options: BffCookieOptions[] = [
    { path: '/' },
    { path: '/', maxAge: 300, sameSite: 'none' },
    { path: '/a b', domain: '.app.example', expires: new Date(0), httpOnly: false, secure: false, sameSite: false },
    { path: '/x', partitioned: true, priority: 'high', sameSite: true, maxAge: 0 },
  ];
  for (const value of ['', 'plain', 'a b;c,"d"\\', '100%', 'é\r\nSet-Cookie: x=1', '{"a":1}', 'a=b==']) {
    for (const each of options) assert.equal(jar().cookies.serialize('__Host-a', value, each), stringifySetCookie({ name: '__Host-a', value, ...defaults, ...each }), value);
  }
});

test('the header reads as it does in SvelteKit', () => {
  for (const header of ['', 'a=1', ' a = 1 ;b=2', 'a=1; a=2', 'a=%41%zz; b=%C3%A9', 'a; b=1', 'a=b=c', '__proto__=1; constructor=2', '="x"; q="quoted"', 'a=\t1\t', ';;a=1;;']) {
    assert.deepEqual(Object.fromEntries(jar(header).cookies.getAll().map(({ name, value }) => [`k:${name}`, value])), Object.fromEntries(Object.entries(parseCookie(header)).map(([name, value]) => [`k:${name}`, value])), header);
  }
});

test('a cookie of another path or domain is written and not read, and the longest path wins', () => {
  const { cookies, lines } = jar('a=sent', '/shop/cart');
  cookies.set('a', 'other', { path: '/admin' });
  cookies.set('a', 'foreign', { path: '/', domain: 'example.org' });
  assert.equal(cookies.get('a'), 'sent');
  cookies.set('a', 'shop', { path: '/shop' });
  cookies.set('a', 'root', { path: '/', domain: 'app.example' });
  assert.equal(cookies.get('a'), 'shop');
  cookies.delete('a', { path: '/shop' });
  assert.isUndefined(cookies.get('a'));
  assert.lengthOf(lines(), 4, 'one line for each name, path and domain');
});

test('what would break the header is refused, and the error does not hold the value', () => {
  const { cookies } = jar();
  const set = (name: string, options: object, value = 'hunter2') => () => cookies.set(name, value, { path: '/', ...options } as BffCookieOptions);
  for (const [run, what] of [
    [set('a b', {}), /invalid name/],
    [set('a\r\nb', {}), /invalid name/],
    [set('a', { encode: (value: string) => `${value};` }), /invalid value/],
    [set('a', { path: 'x' }), /invalid path/],
    [set('a', { path: '/;Domain=evil.example' }), /invalid path/],
    [set('a', { domain: 'a;b' }), /invalid domain/],
    [set('a', { maxAge: 1.5 }), /invalid maxAge/],
    [set('a', { expires: new Date(Number.NaN) }), /invalid expires/],
    [set('a', { sameSite: 'loose' }), /invalid sameSite/],
    [set('a', { priority: 'top' }), /invalid priority/],
  ] as const) {
    try {
      run();
      assert.fail(`${what} was not refused`);
    } catch (error) {
      assert.match((error as Error).message, what);
      assert.notInclude((error as Error).message, 'hunter2');
    }
  }
  assert.match(cookies.serialize('a', '1', { path: '/', secure: undefined, httpOnly: undefined }), /HttpOnly; Secure/, 'an option left undefined keeps its default');
});
