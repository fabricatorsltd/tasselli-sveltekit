import type { RequestEvent } from '@sveltejs/kit';
import { sitemapHandler } from '@fabricatorsltd/tasselli-sveltekit-seo/sitemap';
import { docs, pages, posts } from '../../lib/content';
import { privatePaths, routes } from '../../lib/routes';
import { config } from '../../lib/server/bff';
import type { RequestHandler } from './$types';

const sitemap = sitemapHandler<RequestEvent>({
  routes,
  origin: (event) => config(event).publicOrigin,
  // Dynamic entries: every page is in route space, untranslated, and checked against the policy.
  reserved: privatePaths,
  entries: () => [
    ...pages.map((page) => ({ path: `/${page.slug}` })),
    ...posts.map((post) => ({ path: `/blog/${post.slug}`, lastmod: post.published })),
    ...docs.map((doc) => ({ path: `/docs/${doc.path}` })),
    { path: '/docs' },
  ],
});

export const GET: RequestHandler = (event) => sitemap(event);
