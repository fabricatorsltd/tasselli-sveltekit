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
