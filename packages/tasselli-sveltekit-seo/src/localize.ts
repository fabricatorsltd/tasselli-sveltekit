import { publicPathCandidates, routePolicy, servedBy, tailPath, type PathParams, type PublicRoute, type RouteTable } from './table.ts';

// Public URL shape: locale prefix, translated leading segments, hreflang sets, locale negotiation and the redirects
// that keep indexed URLs alive. Everything is a pure function over the route table.

/** An origin such as `https://app.example`: http or https, no path, query or credentials. Returns it normalized. */
export function assertOrigin(value: unknown, where = 'origin'): string {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new TypeError(`${where} must be an absolute origin such as https://app.example.`);
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError(`${where} must be an http or https origin without path, query or credentials.`);
  }
  return url.origin;
}

export function routeById(routes: RouteTable, id: string): PublicRoute {
  const route = routes.routes.find((candidate) => candidate.id === id);
  if (!route) throw new TypeError(`No public route has the id "${id}".`);
  return route;
}

export interface LocalizedPathOptions {
  /** Values for the route's parameters (`{ slug: 'first-post' }`, `{ rest: 'a/b' }`); encoded for the URL. */
  params?: PathParams;
  /** The path after the route's leading segments, already encoded and starting with `/` (from `routePolicy().rest`). */
  rest?: string;
}

/**
 * The public path of a route in a locale: the locale prefix, the translated leading segments and the rest. The home
 * route in `de` is `/de`. A table without locales takes no locale and returns the plain route path.
 */
export function localizedPath(routes: RouteTable, id: string, locale?: string | null, options: LocalizedPathOptions = {}): string {
  const route = routeById(routes, id);
  const rest = options.rest ?? tailPath(route, options.params);
  if (!routes.locales) {
    if (locale) throw new TypeError('The route table is not localized.');
    return joinPath(route.prefix, rest);
  }
  if (!locale || !routes.locales.includes(locale)) throw new TypeError(`"${String(locale)}" is not one of the locales.`);
  return `/${[locale, ...route.slugs[locale]!].join('/')}${rest}`;
}

/** `/` and the segments: a route with no literal first segment (`/[page]`) gives `/about`, never `//about`. */
function joinPath(prefix: readonly string[], rest: string): string {
  return `/${[...prefix, ...rest.split('/').filter(Boolean)].join('/')}`;
}

export interface Alternate {
  hreflang: string;
  href: string;
}

export interface AlternatesOptions extends LocalizedPathOptions {
  /** The configured public origin; never the request Host. Without it, hrefs are paths. */
  origin?: string;
  /** The locales this page exists in (default: all). Must include every one a reader can reach from the set. */
  locales?: readonly string[];
}

/**
 * The hreflang set of a page: one entry per available locale, including the page itself, plus `x-default` (the base
 * locale, or the first available one). Built from the same path function for every member, so the set is reciprocal.
 */
export function alternates(routes: RouteTable, id: string, options: AlternatesOptions = {}): Alternate[] {
  if (!routes.locales) return [];
  const available = options.locales ?? routes.locales;
  for (const locale of available) if (!routes.locales.includes(locale)) throw new TypeError(`"${locale}" is not one of the locales.`);
  const wanted = routes.locales.filter((locale) => available.includes(locale));
  if (wanted.length === 0) throw new TypeError('A page needs at least one locale.');
  const origin = options.origin === undefined ? undefined : assertOrigin(options.origin);
  const href = (locale: string) => {
    const path = localizedPath(routes, id, locale, options);
    return origin === undefined ? path : new URL(path, origin).href;
  };
  const list = wanted.map((locale) => ({ hreflang: locale, href: href(locale) }));
  const base = routes.baseLocale && wanted.includes(routes.baseLocale) ? routes.baseLocale : wanted[0]!;
  return [...list, { hreflang: 'x-default', href: href(base) }];
}

export interface LocaleChoice {
  /** The locale cookie, when the visitor has one. */
  cookie?: string | null;
  /** The `Accept-Language` header. */
  acceptLanguage?: string | null;
}

/**
 * Picks one of the locales: the cookie when it names one, else the best `Accept-Language` match (exact tag, then the
 * language without region, then any locale of that language), else the base locale.
 */
export function negotiateLocale(routes: RouteTable, choice: LocaleChoice = {}): string {
  const locales = routes.locales;
  if (!locales) throw new TypeError('The route table is not localized.');
  const fallback = routes.baseLocale ?? locales[0]!;
  const lower = new Map(locales.map((locale) => [locale.toLowerCase(), locale]));
  const cookie = choice.cookie?.trim();
  if (cookie && locales.includes(cookie)) return cookie;
  const ranges: { tag: string; q: number; order: number }[] = [];
  for (const [order, item] of (choice.acceptLanguage ?? '').slice(0, 1024).split(',').entries()) {
    const [tag, ...parameters] = item.trim().split(';');
    if (!tag || tag === '*') continue;
    const weight = parameters.map((parameter) => /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(parameter)?.[1]).find((value) => value !== undefined);
    const q = weight === undefined ? 1 : Number(weight);
    if (Number.isFinite(q) && q > 0) ranges.push({ tag: tag.trim().toLowerCase(), q, order });
  }
  ranges.sort((a, b) => b.q - a.q || a.order - b.order);
  for (const { tag } of ranges) {
    const exact = lower.get(tag);
    if (exact) return exact;
    const language = tag.split('-')[0]!;
    const base = lower.get(language);
    if (base) return base;
    const sibling = locales.find((locale) => locale.toLowerCase().split('-')[0] === language);
    if (sibling) return sibling;
  }
  return fallback;
}

export interface RedirectInput extends LocaleChoice {
  url: URL;
  /**
   * The route SvelteKit chose for the request (`event.route`). A redirect is answered only when it is the public
   * pattern the URL matches; without it, nothing is redirected.
   */
  route: { id: string | null } | undefined;
}

/**
 * The redirect for a URL that is not the current public URL, or null. Two cases, both only in a localized table:
 * - an unprefixed public path (`/pricing`) answers 307 to its localized URL, in the locale chosen from the cookie or
 *   `Accept-Language`. The target depends on the visitor, so it is temporary, `Cache-Control: private, no-cache` and
 *   varies on both;
 * - a previous slug (`/de/preisliste`) answers 308 to the current slug, keeping the rest of the path and the query. It
 *   does not depend on the visitor, so it may be cached.
 * Both need proof that the URL is the public page: `input.route.id` must be the matched pattern. The target of either
 * redirect is served by the same route as the request (`reroute` maps the alias, and the unprefixed path is already in
 * route space), so a private route at the same path (`/login` next to a public `/[page]`) is never redirected. A path in
 * another locale's slug, or one no public route covers, is not redirected: it stays private and answers 404.
 */
export function publicRedirect(routes: RouteTable, input: RedirectInput): Response | null {
  if (!routes.locales) return null;
  const { url } = input;
  const route = { id: input.route?.id ?? null };
  const policy = routePolicy(routes, { url, route });
  if (policy.visibility === 'public') {
    if (!policy.alias || !policy.id || !policy.locale) return null;
    const location = `${localizedPath(routes, policy.id, policy.locale, { rest: policy.rest })}${url.search}`;
    return new Response(null, { status: 308, headers: { Location: location, 'Cache-Control': 'public, max-age=3600' } });
  }
  const unprefixed = publicPathCandidates(routes, url.pathname).find((candidate) => servedBy(route.id, candidate.route.pattern));
  if (!unprefixed) return null;
  const locale = negotiateLocale(routes, input);
  const location = `${localizedPath(routes, unprefixed.route.id, locale, { rest: unprefixed.rest })}${url.search}`;
  return new Response(null, { status: 307, headers: { Location: location, 'Cache-Control': 'private, no-cache', Vary: 'Accept-Language, Cookie' } });
}

/**
 * A SvelteKit `reroute` hook: maps a localized public path, current or previous slug, to the route that serves it
 * (`/de/preise/x` and `/de/preisliste/x` to `/pricing/x`), so `src/routes` holds one untranslated tree. Any other path
 * is left alone. It decides from the URL alone, as `reroute` must; whether the request is public is decided after
 * routing, from the route SvelteKit chose.
 */
export function reroute(routes: RouteTable): (event: { url: URL }) => string | undefined {
  return ({ url }) => {
    const policy = routePolicy(routes, url);
    if (policy.visibility !== 'public' || !policy.locale || !policy.id) return undefined;
    return joinPath(routeById(routes, policy.id).prefix, policy.rest);
  };
}
