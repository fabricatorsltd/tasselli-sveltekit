import { alternates, assertOrigin, localizedPath, type Alternate } from '../localize.ts';
import { jsonLd, type JsonLdNode } from '../schema.ts';
import { routePolicy, servedBy, type MessageFunction, type RouteTable } from '../table.ts';

export { alternates, localizedPath } from '../localize.ts';
export type { Alternate, AlternatesOptions, LocalizedPathOptions } from '../localize.ts';
export { slugMapCheck } from '../table.ts';

// Head metadata: the URL part (canonical, hreflang) is computed on the server from the route table and the configured
// origin; the text part comes from message functions called with the page's locale.

/** A public page asked for through a URL, or in a locale, where it does not exist: the framework answers 404 with the message. */
export class PageNotFoundError extends Error {
  override readonly name = 'PageNotFoundError';
}

/** What a load function hands to `<Seo>`: plain data, safe to serialize. */
export interface SeoData {
  /** The configured public origin. */
  origin: string;
  /** The page's locale, or null in a table without locales. */
  locale: string | null;
  /** The page's own URL, normalized, without query or fragment. */
  canonical: string;
  /** One entry per available locale, the page included, and `x-default`; empty without locales. */
  alternates: Alternate[];
}

export interface SeoOptions {
  /** The configured public origin (never the request Host). */
  origin: string;
  /** The locales this page exists in (default: all). Must include the page's own locale. */
  locales?: readonly string[];
}

/**
 * Load helper for a public page: reads the route and locale from the URL and checks the route that serves it, so
 * `+page.server.ts` returns `{ seo: seo(routes, event, { origin }) }`. A private URL, an alias, a URL no public route
 * covers and a request served by another route throw: those pages carry no canonical and no hreflang. A public page's
 * route reached through a URL that is not its public URL, and a page that does not exist in the URL's locale
 * (`options.locales`), throw a `PageNotFoundError`.
 */
export function seo(routes: RouteTable, event: { url: URL; route: { id: string | null } }, options: SeoOptions): SeoData {
  const origin = assertOrigin(options.origin);
  const policy = routePolicy(routes, { url: event.url, route: { id: event.route?.id ?? null } });
  if (policy.visibility !== 'public' || policy.alias || !policy.id || (routes.locales && !policy.locale)) {
    // A public page's route reached through another URL (`/de/pricing` rerouted by a `/[page]` pattern to the pricing
    // route, whose German URL is `/de/preise`): the page exists, this URL does not.
    if (routes.routes.some((route) => servedBy(event.route?.id, route.pattern))) throw new PageNotFoundError('Not found');
    throw new TypeError(`seo() was called for ${event.url.pathname}, which is not a current public page.`);
  }
  // Normalized: every segment decoded and encoded again, so /a%61 and /aa have one canonical URL.
  const rest = policy.rest
    .split('/')
    .filter(Boolean)
    .map((segment) => encodeURIComponent(decodeURIComponent(segment)));
  const normalized = rest.length ? `/${rest.join('/')}` : '';
  const locale = policy.locale;
  // A post without a German version: the URL is well formed, the page does not exist.
  if (locale && options.locales && !options.locales.includes(locale)) throw new PageNotFoundError(`This page is not available in "${locale}".`);
  const canonical = new URL(localizedPath(routes, policy.id, locale, { rest: normalized }), origin).href;
  return {
    origin,
    locale,
    canonical,
    alternates: alternates(routes, policy.id, { origin, rest: normalized, locales: options.locales }),
  };
}

export interface SeoImage {
  /** A path on the site (`/og/pricing.png`) or an absolute http(s) URL. */
  src: string;
  alt: MessageFunction;
  width?: number;
  height?: number;
}

export interface SeoInput {
  title: MessageFunction;
  description: MessageFunction;
  image?: SeoImage;
  /** `og:type`. Default `website`. */
  type?: 'website' | 'article' | 'product' | 'profile';
  /** Default `summary_large_image` with an image, `summary` without. */
  twitterCard?: 'summary' | 'summary_large_image';
  siteName?: MessageFunction;
  /** Structured data from the `/schema` builders. */
  jsonLd?: JsonLdNode | readonly JsonLdNode[];
  /** Path of a Markdown alternate of this page (`/en/docs/setup.md`), announced with `link rel="alternate"`. */
  markdown?: string;
}

export interface SeoProps extends SeoInput {
  /** Overrides `page.data.seo`. */
  data?: SeoData;
}

export type HeadTag =
  | { tag: 'title'; text: string }
  | { tag: 'meta'; name?: string; property?: string; content: string }
  | { tag: 'link'; rel: string; href: string; hreflang?: string; type?: string }
  | { tag: 'json-ld'; html: string };

function message(fn: MessageFunction, locale: string | null, where: string): string {
  if (typeof fn !== 'function') throw new TypeError(`${where} must be a message function, not literal text.`);
  const value = locale ? fn(undefined, { locale }) : fn();
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${where} produced no text.`);
  return value;
}

function absolute(value: string, origin: string, where: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value, origin);
  } catch {
    throw new TypeError(`${where} must be a path or an absolute URL.`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new TypeError(`${where} must be an http or https URL.`);
  return parsed.href;
}

/** `de` to `de`, `pt-BR` to `pt_BR`: Open Graph writes the territory after an underscore. */
const ogLocale = (locale: string) => locale.replace('-', '_');

/**
 * The tags of a public page, in order: title, description, canonical, hreflang, Open Graph, Twitter card, Markdown
 * alternate, JSON-LD. `<Seo>` renders exactly this list.
 */
export function headTags(data: SeoData, input: SeoInput): HeadTag[] {
  const title = message(input.title, data.locale, 'title');
  const description = message(input.description, data.locale, 'description');
  const tags: HeadTag[] = [
    { tag: 'title', text: title },
    { tag: 'meta', name: 'description', content: description },
    { tag: 'link', rel: 'canonical', href: data.canonical },
  ];
  for (const alternate of data.alternates) tags.push({ tag: 'link', rel: 'alternate', hreflang: alternate.hreflang, href: alternate.href });
  tags.push(
    { tag: 'meta', property: 'og:type', content: input.type ?? 'website' },
    { tag: 'meta', property: 'og:title', content: title },
    { tag: 'meta', property: 'og:description', content: description },
    { tag: 'meta', property: 'og:url', content: data.canonical },
  );
  if (input.siteName) tags.push({ tag: 'meta', property: 'og:site_name', content: message(input.siteName, data.locale, 'siteName') });
  if (data.locale) {
    tags.push({ tag: 'meta', property: 'og:locale', content: ogLocale(data.locale) });
    for (const alternate of data.alternates) {
      if (alternate.hreflang !== 'x-default' && alternate.hreflang !== data.locale) tags.push({ tag: 'meta', property: 'og:locale:alternate', content: ogLocale(alternate.hreflang) });
    }
  }
  tags.push({ tag: 'meta', name: 'twitter:card', content: input.twitterCard ?? (input.image ? 'summary_large_image' : 'summary') });
  tags.push({ tag: 'meta', name: 'twitter:title', content: title }, { tag: 'meta', name: 'twitter:description', content: description });
  if (input.image) {
    const src = absolute(input.image.src, data.origin, 'image.src');
    const alt = message(input.image.alt, data.locale, 'image.alt');
    tags.push({ tag: 'meta', property: 'og:image', content: src }, { tag: 'meta', property: 'og:image:alt', content: alt });
    if (input.image.width) tags.push({ tag: 'meta', property: 'og:image:width', content: String(input.image.width) });
    if (input.image.height) tags.push({ tag: 'meta', property: 'og:image:height', content: String(input.image.height) });
    tags.push({ tag: 'meta', name: 'twitter:image', content: src }, { tag: 'meta', name: 'twitter:image:alt', content: alt });
  }
  if (input.markdown !== undefined) {
    // A path on the site: `//host/x` and `/\host/x` resolve to another origin, so the result is checked, not the text.
    const href = input.markdown.startsWith('/') ? new URL(input.markdown, data.origin) : undefined;
    if (!href || href.origin !== data.origin) throw new TypeError('markdown must be a path on the site, starting with a single /.');
    tags.push({ tag: 'link', rel: 'alternate', type: 'text/markdown', href: href.href });
  }
  if (input.jsonLd !== undefined) tags.push({ tag: 'json-ld', html: jsonLd(input.jsonLd) });
  return tags;
}
