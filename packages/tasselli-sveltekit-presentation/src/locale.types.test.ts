// Checked by svelte-check (npm run check): SvelteKit's cookies fit the Kit's type and the Kit's type fits SvelteKit's, so a
// product may name either.
import type { Cookies, RequestEvent } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { chosenLocale, syncLocaleCookie, type LocaleCookies } from './locale.ts';

type Used = Pick<Cookies, 'get' | 'set' | 'delete'>;

test('the cookies of a request and the type of /locale are one shape', () => {
  const inKit = (cookies: Used): LocaleCookies => cookies;
  const inSvelteKit = (cookies: LocaleCookies): Used => cookies;
  const options = (set: Parameters<Cookies['set']>[2]): Parameters<LocaleCookies['set']>[2] => set;
  const back = (set: Parameters<LocaleCookies['set']>[2]): Parameters<Cookies['set']>[2] => set;
  const handle = (event: RequestEvent) => {
    syncLocaleCookie(event.cookies, 'de', { locales: ['de'] });
    return chosenLocale(event.cookies, { locales: ['de'] });
  };
  const values = new Map<string, string>();
  const cookies = { get: (name: string) => values.get(name), set: (name: string, value: string) => void values.set(name, value), delete: () => {} };
  assert.equal(handle({ cookies } as unknown as RequestEvent), undefined);
  assert.equal(inSvelteKit(inKit(cookies)).get('PARAGLIDE_LOCALE'), 'de');
  assert.deepEqual([options({ path: '/' }), back({ path: '/' })], [{ path: '/' }, { path: '/' }]);
});
