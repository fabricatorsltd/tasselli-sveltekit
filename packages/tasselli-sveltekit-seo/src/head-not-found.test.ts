import { isHttpError } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { seo as publicSeo } from './head.ts';
import { defineRoutes } from './policy.ts';
import { PageNotFoundError, seo } from '@tasselli/seo/head';

const routes = defineRoutes({ public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
const origin = 'https://app.example';
const thrown = (call: () => unknown): unknown => {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
};

test('a page that is not there is a PageNotFoundError in the core and the 404 of SvelteKit, with one message, on /head', () => {
  for (const [path, locales, message] of [
    ['/de/pricing', undefined, 'Not found'],
    ['/en/pricing', ['de'], 'This page is not available in "en".'],
  ] as const) {
    const event = { url: new URL(`${origin}${path}`), route: { id: '/pricing' } };
    const core = thrown(() => seo(routes, event, { origin, locales }));
    assert.instanceOf(core, PageNotFoundError);
    assert.equal((core as Error).message, message);
    const kit = thrown(() => publicSeo(routes, event, { origin, locales }));
    assert.isTrue(isHttpError(kit, 404));
    assert.deepEqual((kit as { body: unknown }).body, { message, status: 404 });
  }
});

test('any other refusal passes /head as it is', () => {
  const event = { url: new URL(`${origin}/login`), route: { id: '/login' } };
  assert.instanceOf(thrown(() => publicSeo(routes, event, { origin })), TypeError);
});
