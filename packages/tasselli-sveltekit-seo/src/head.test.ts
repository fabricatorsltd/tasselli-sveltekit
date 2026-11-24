import { isHttpError } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { headTags, seo, type SeoData } from './head.ts';
import { defineRoutes, matchPublicPath, reroute } from './policy.ts';
import { faqPage } from './schema.ts';

const message = (table: Record<string, string>) => (_inputs?: unknown, options?: { locale?: string }) => table[options?.locale ?? 'en'] ?? '';
const routes = defineRoutes({
  public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }, { id: 'post', path: '/blog/[slug]' }],
  localized: { locales: ['en', 'de'] },
});
const origin = 'https://app.example';
// The event of a load: the URL and the route SvelteKit chose for it (here, the public pattern the rerouted path matches).
const event = (table: typeof routes, path: string) => {
  const url = new URL(`${origin}${path}`);
  return { url, route: { id: matchPublicPath(table, reroute(table)({ url }) ?? url.pathname)?.route.pattern ?? null } };
};
const at = (path: string, locales?: string[]) => seo(routes, event(routes, path), { origin, locales });

test('seo() builds the canonical URL and the hreflang set from the route table and the configured origin', () => {
  const data = at('/de/preise?utm_source=x#frag');
  assert.deepEqual(data, {
    origin,
    locale: 'de',
    canonical: 'https://app.example/de/preise',
    alternates: [
      { hreflang: 'en', href: 'https://app.example/en/pricing' },
      { hreflang: 'de', href: 'https://app.example/de/preise' },
      { hreflang: 'x-default', href: 'https://app.example/en/pricing' },
    ],
  });
  assert.strictEqual(at('/en').canonical, 'https://app.example/en');
  assert.strictEqual(at('/en/blog/a%61/').canonical, 'https://app.example/en/blog/aa', 'the canonical URL is normalized');
  assert.strictEqual(at('/en/blog/a%2Fb').canonical, 'https://app.example/en/blog/a%2Fb');
  assert.deepEqual(at('/de/blog/x', ['de']).alternates.map((a) => a.hreflang), ['de', 'x-default']);
  let failure: unknown;
  try {
    at('/en/blog/x', ['de']);
  } catch (error) {
    failure = error;
  }
  assert.isTrue(isHttpError(failure, 404), 'a page missing in the locale is a 404, not a server error');
  assert.match((failure as { body: { message: string } }).body.message, /not available in "en"/);
});

test('seo() refuses a page that is not a current public page', () => {
  for (const path of ['/login', '/api/state', '/de/pricing', '/en/unknown']) assert.throws(() => at(path), /not a current public page/, path);
  // The URL reaches a public page's route but is not its public URL: unprefixed, or a previous slug.
  const notFound = (call: () => unknown) => {
    try {
      call();
    } catch (error) {
      return isHttpError(error, 404);
    }
    return false;
  };
  assert.isTrue(notFound(() => at('/pricing')));
  const aliased = defineRoutes({ public: [{ path: '/a', slug: { en: 'a', de: 'b' }, aliases: { de: 'old' } }], localized: { locales: ['en', 'de'] } });
  assert.isTrue(notFound(() => seo(aliased, event(aliased, '/de/old'), { origin })));
  assert.throws(() => seo(routes, event(routes, '/en'), { origin: 'https://app.example/x' }), /origin/);
  assert.throws(() => seo(routes, { url: new URL(`${origin}/en/blog/new`), route: { id: '/blog/new' } }, { origin }), /not a current public page/, 'served by a private route');
  assert.throws(() => seo(routes, { url: new URL(`${origin}/en`), route: { id: null } }, { origin }), /not a current public page/, 'unknown route');
});

const data: SeoData = at('/de/preise');
const input = {
  title: message({ en: 'Pricing', de: 'Preise' }),
  description: message({ en: 'What it costs', de: 'Was es kostet' }),
  image: { src: '/og/pricing.png', alt: message({ en: 'Chart', de: 'Diagramm' }), width: 1200, height: 630 },
  siteName: message({ en: 'Acme', de: 'Acme' }),
};

test('headTags lists title, description, canonical, hreflang, Open Graph and Twitter tags in the page locale', () => {
  const tags = headTags(data, input);
  const meta = (key: string) => tags.filter((t) => t.tag === 'meta' && (t.name === key || t.property === key)).map((t) => (t as { content: string }).content);
  assert.deepEqual(tags[0], { tag: 'title', text: 'Preise' });
  assert.deepEqual(meta('description'), ['Was es kostet']);
  assert.deepEqual(tags.filter((t) => t.tag === 'link' && t.rel === 'canonical'), [{ tag: 'link', rel: 'canonical', href: 'https://app.example/de/preise' }]);
  assert.deepEqual(tags.filter((t) => t.tag === 'link' && t.rel === 'alternate').map((t) => (t as { hreflang: string }).hreflang), ['en', 'de', 'x-default']);
  assert.deepEqual([meta('og:type'), meta('og:title'), meta('og:url'), meta('og:locale'), meta('og:locale:alternate'), meta('og:site_name')], [['website'], ['Preise'], ['https://app.example/de/preise'], ['de'], ['en'], ['Acme']]);
  assert.deepEqual([meta('og:image'), meta('og:image:alt'), meta('og:image:width'), meta('twitter:image')], [['https://app.example/og/pricing.png'], ['Diagramm'], ['1200'], ['https://app.example/og/pricing.png']]);
  assert.deepEqual([meta('twitter:card'), meta('twitter:title')], [['summary_large_image'], ['Preise']]);
  assert.deepEqual(headTags(data, { title: input.title, description: input.description }).filter((t) => t.tag === 'meta' && t.name === 'twitter:card'), [{ tag: 'meta', name: 'twitter:card', content: 'summary' }]);
});

test('headTags takes message functions only, and adds a Markdown alternate and JSON-LD on request', () => {
  assert.throws(() => headTags(data, { ...input, title: 'Pricing' as never }), /message function/);
  assert.throws(() => headTags(data, { ...input, description: message({ en: 'x' }) }), /produced no text/, 'a missing catalog entry is an error');
  assert.throws(() => headTags(data, { ...input, image: { ...input.image, src: 'javascript:alert(1)' } }), /http or https/);
  for (const markdown of ['relative.md', '//evil.example/x.md', '/\\evil.example/x.md', 'https://evil.example/x.md']) {
    assert.throws(() => headTags(data, { ...input, markdown }), /path on the site/, markdown);
  }
  const tags = headTags(data, { ...input, markdown: '/de/preise.md', jsonLd: faqPage([{ question: 'Q', answer: 'A' }]) });
  assert.deepEqual(tags.find((t) => t.tag === 'link' && t.type), { tag: 'link', rel: 'alternate', type: 'text/markdown', href: 'https://app.example/de/preise.md' });
  const block = tags.find((t) => t.tag === 'json-ld') as { html: string };
  assert.match(block.html, /^<script type="application\/ld\+json">/);
});

test('a table without locales has a canonical URL and no hreflang', () => {
  const plain = defineRoutes({ public: ['/', '/about'] });
  const result = seo(plain, event(plain, '/about'), { origin });
  assert.deepEqual([result.locale, result.canonical, result.alternates], [null, 'https://app.example/about', []]);
  const tags = headTags(result, { title: () => 'About', description: () => 'About us' });
  assert.isUndefined(tags.find((t) => t.tag === 'meta' && t.property === 'og:locale'));
});

test('seo() works for a declared public page that a less specific public pattern also matches', () => {
  const cms = defineRoutes({ public: ['/[page]', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  assert.strictEqual(seo(cms, { url: new URL(`${origin}/de/preise`), route: { id: '/(public)/pricing' } }, { origin }).canonical, 'https://app.example/de/preise');
  assert.strictEqual(seo(cms, { url: new URL(`${origin}/en/about`), route: { id: '/(public)/[page]' } }, { origin }).canonical, 'https://app.example/en/about');
  const docs = defineRoutes({ public: ['/docs/[...rest]', '/docs/api'] });
  assert.strictEqual(seo(docs, { url: new URL(`${origin}/docs/api`), route: { id: '/docs/api' } }, { origin }).canonical, 'https://app.example/docs/api');
});

test('a public page reached through a URL that is not its public URL answers 404, not a server error', () => {
  const cms = defineRoutes({ public: ['/[page]', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }], localized: { locales: ['en', 'de'] } });
  let failure: unknown;
  try {
    seo(cms, { url: new URL(`${origin}/de/pricing`), route: { id: '/(public)/pricing' } }, { origin });
  } catch (error) {
    failure = error;
  }
  assert.isTrue(isHttpError(failure, 404));
  assert.throws(() => seo(cms, { url: new URL(`${origin}/en/login`), route: { id: '/login' } }, { origin }), TypeError, undefined, 'a private route calling seo() is a mistake');
});
