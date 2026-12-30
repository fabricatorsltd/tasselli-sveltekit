import { assert, test, vi } from 'vitest';
import { defineRoutes } from './policy.ts';
import { sitemapHandler } from './sitemap.ts';

const routes = defineRoutes({ public: ['/', { id: 'post', path: '/blog/[slug]' }] });
const origin = 'https://app.example';

test('a changed list shows after a minute, and another address has its own', async () => {
  vi.useFakeTimers();
  try {
    let slug = 'first';
    let reads = 0;
    const handler = sitemapHandler({ routes, origin, entries: () => (reads++, [{ path: `/blog/${slug}` }]) });
    const text = async (url = 'https://app.example/sitemap.xml') => (await handler({ url: new URL(url) })).text();
    assert.include(await text(), '/blog/first');
    slug = 'second';
    vi.advanceTimersByTime(59_000);
    assert.include(await text(), '/blog/first');
    assert.include(await text('https://other.example/sitemap.xml'), '/blog/second');
    vi.advanceTimersByTime(2_000);
    assert.include(await text(), '/blog/second');
    assert.strictEqual(reads, 3);
  } finally {
    vi.useRealTimers();
  }
});

test('one address written in other ways is one sitemap, and an escaped slash or percent stays another', async () => {
  let reads = 0;
  const handler = sitemapHandler({ routes, origin, entries: () => (reads++, [{ path: '/blog/first' }]) });
  const readsOf = async (...paths: string[]) => {
    reads = 0;
    for (const path of paths) assert.strictEqual((await handler({ url: new URL(path, origin) })).status, 200);
    return reads;
  };
  assert.strictEqual(await readsOf('/sitemap.xml', '/%73itemap.xml', '/s%69temap.xml', '/%73%69temap%2exml'), 1);
  assert.strictEqual(await readsOf('/caf%c3%a9/sitemap.xml', '/caf%C3%A9/%73itemap.xml'), 1);
  assert.strictEqual(await readsOf('/a%2fb/sitemap.xml', '/a%2Fb/sitemap.xml', '/a/b/sitemap.xml', '/%2573itemap.xml'), 3);
  assert.strictEqual(await readsOf('/%ff/sitemap.xml'), 1);
});
