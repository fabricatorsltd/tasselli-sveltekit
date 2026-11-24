import { defineRoutes } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { m } from './messages';

export const locales = ['en', 'de'] as const;

// Public pages carry their locale in the URL; pricing, blog and legal have translated slugs from the message catalog.
export const routes = defineRoutes({
  public: [
    '/',
    { id: 'pricing', path: '/pricing', slug: m.route_pricing, aliases: m.route_pricing_aliases },
    { id: 'blog', path: '/blog/[slug]', slug: m.route_blog },
    '/docs/[...rest]',
    { id: 'legal', path: '/legal/privacy', slug: m.route_legal },
    // Content-managed pages at /<locale>/<page>, next to the private /login, /account and /health.
    '/[page]',
  ],
  localized: { locales: [...locales], baseLocale: 'en' },
  // Machine-readable files served to everyone: no robots restriction, not pages.
  assets: ['/robots.txt', '/sitemap.xml', '/llms.txt', ...locales.map((locale) => `/${locale}/llms.txt`)],
});

/**
 * The product's private paths. `/[page]` covers the one-segment ones, which `slugMapCheck` reports; they stay private
 * because the route that serves them is not `/[page]`. The sitemap drops entries under them.
 */
export const privatePaths = ['/login', '/account', '/api', '/health'];

/** The crawler policy of the fixture: the Kit defaults, plus a token the product wants to allow and one it wants denied. */
export const aiCrawlers = { overrides: { 'Google-Extended': 'allow', Bytespider: 'deny' } } as const;
