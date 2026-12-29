import { error } from '@sveltejs/kit';
import { PageNotFoundError, seo as pageSeo, type SeoData, type SeoOptions } from './core/head.ts';
import type { RouteTable } from './table.ts';

export { alternates, headTags, localizedPath, slugMapCheck } from './core/head.ts';
export type { Alternate, AlternatesOptions, HeadTag, LocalizedPathOptions, SeoData, SeoImage, SeoInput, SeoOptions, SeoProps } from './core/head.ts';

/**
 * Load helper for a public page: reads the route and locale from the URL and checks the route that serves it, so
 * `+page.server.ts` returns `{ seo: seo(routes, event, { origin }) }`. A private URL, an alias, a URL no public route
 * covers and a request served by another route throw: those pages carry no canonical and no hreflang. A public page's
 * route reached through a URL that is not its public URL, and a page that does not exist in the URL's locale
 * (`options.locales`), answer 404.
 */
export function seo(routes: RouteTable, event: { url: URL; route: { id: string | null } }, options: SeoOptions): SeoData {
  try {
    return pageSeo(routes, event, options);
  } catch (failure) {
    if (failure instanceof PageNotFoundError) error(404, failure.message);
    throw failure;
  }
}
