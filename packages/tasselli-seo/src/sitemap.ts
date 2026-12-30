import { alternates, assertOrigin, localizedPath } from './localize.ts';
import { matchPublicPath, routePolicy, type PublicRoute, type RouteTable } from './table.ts';

// sitemap.xml from the public route table and a product callback for dynamic entries. Every entry is checked against
// the policy, so a private path cannot be listed.

export interface SitemapEntry {
  /** A path in route space: no locale prefix, untranslated (`/blog/first-post`). It must match a public route. */
  path: string;
  /** W3C date or date-time, or a Date. */
  lastmod?: Date | string;
  /** The locales this entry exists in (default: all). */
  locales?: readonly string[];
}

/** The request event a handler receives; a SvelteKit `RequestEvent` is one. */
export type UrlEvent = { url: URL };

export interface SitemapOptions<E extends UrlEvent = UrlEvent> {
  routes: RouteTable;
  /** The configured public origin, or a function of the request that reads it from the configuration. */
  origin: string | ((event: E) => string);
  /**
   * Dynamic entries. The handler keeps the sitemap for a minute per address, so the list must depend on nothing else of
   * the request (no cookie, no header). It must not change between the requests that serve one sitemap (the index and its parts),
   * because parts are cut by counting.
   */
  entries?: (event: E) => AsyncIterable<SitemapEntry> | Iterable<SitemapEntry>;
  /**
   * The product's private path prefixes, the list it gives `slugMapCheck` (`/login`, `/blog/new`). An entry at or
   * under one is dropped: a more specific private route serves it, so it is not the public page its pattern suggests.
   */
  reserved?: readonly string[];
  /** At most this many `<url>` elements per file. Default and protocol limit: 50,000. */
  maxUrls?: number;
  /** At most this many bytes per file, uncompressed. Default and protocol limit: 52,428,800 (50 MB). */
  maxBytes?: number;
}

const namespace = 'http://www.sitemaps.org/schemas/sitemap/0.9';
const header = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="${namespace}" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n`;
const footer = '</urlset>\n';
const w3cDate = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;
const encoder = new TextEncoder();
const bytesOf = (value: string) => encoder.encode(value).length;

export const sitemapLimits = Object.freeze({ urls: 50_000, bytes: 52_428_800 });

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]!);
}

function lastmodOf(value: Date | string | undefined, path: string): string | undefined {
  if (value === undefined) return undefined;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new TypeError(`Sitemap entry "${path}" has an invalid lastmod.`);
    return value.toISOString();
  }
  if (!w3cDate.test(value)) throw new TypeError(`Sitemap entry "${path}" has a lastmod that is not a W3C date: "${value}".`);
  return value;
}

/** The route of an entry and the rest of its path, or a TypeError for a path no public route covers. */
function matchEntry(routes: RouteTable, entry: SitemapEntry): { route: PublicRoute; rest: string } {
  if (typeof entry?.path !== 'string' || !entry.path.startsWith('/') || /[?#]/.test(entry.path)) {
    throw new TypeError(`A sitemap entry needs a path such as /blog/first-post, without query or fragment.`);
  }
  const match = matchPublicPath(routes, entry.path);
  if (!match) throw new TypeError(`Sitemap entry "${entry.path}" is not covered by a public route; private paths cannot be listed.`);
  return match;
}

/** One key per page: the route and its rest with every segment decoded and encoded again, so /a%61 and /aa are one. */
function keyOf(match: { route: PublicRoute; rest: string }): string {
  return `${match.route.id}\n${match.rest.split('/').filter(Boolean).map((segment) => encodeURIComponent(decodeURIComponent(segment))).join('/')}`;
}

/** The URL as emitted, checked again: a URL parser must not have turned it into another page. */
function checked(routes: RouteTable, href: string, id: string, path: string): string {
  const policy = routePolicy(routes, new URL(href));
  if (policy.visibility !== 'public' || policy.alias || policy.id !== id) throw new TypeError(`Sitemap entry "${path}" produced ${href}, which is not the public page.`);
  return href;
}

/** `<url>` blocks of one entry: one per locale, each listing the whole hreflang set. */
function blocksOf(routes: RouteTable, origin: string, entry: SitemapEntry, match: { route: PublicRoute; rest: string }): string[] {
  const lastmod = lastmodOf(entry.lastmod, entry.path);
  const modified = lastmod === undefined ? '' : `<lastmod>${escapeXml(lastmod)}</lastmod>`;
  const id = match.route.id;
  if (!routes.locales) return [`<url><loc>${escapeXml(checked(routes, new URL(localizedPath(routes, id, null, { rest: match.rest }), origin).href, id, entry.path))}</loc>${modified}</url>\n`];
  const set = alternates(routes, id, { origin, rest: match.rest, locales: entry.locales });
  for (const alternate of set) checked(routes, alternate.href, id, entry.path);
  const links = set.map((alternate) => `<xhtml:link rel="alternate" hreflang="${escapeXml(alternate.hreflang)}" href="${escapeXml(alternate.href)}"/>`).join('');
  return set.filter((alternate) => alternate.hreflang !== 'x-default').map((alternate) => `<url><loc>${escapeXml(alternate.href)}</loc>${modified}${links}</url>\n`);
}

/** Paths of the routes with no parameter: the entries every sitemap has. */
function staticPaths(routes: RouteTable): string[] {
  return routes.routes.filter((route) => route.tail === '').map((route) => `/${route.prefix.join('/')}`);
}

interface Built {
  total: number;
  /** The text of the parts kept, by number: the requested one and as many others as fit `keptCharacters`. */
  parts: Map<number, string>;
}

// The handler keeps what it computed, so that requests cannot make it read every entry again at will: for this long,
// for this many addresses, this much text each.
const keptMs = 60_000;
const keptAddresses = 4;
const keptCharacters = 8 * 1024 * 1024;
// A calculation that has not ended after this long no longer holds the others back.
const waitMs = 30_000;

// Workers reject the promise of a calculation whose request ended first (from compatibility date 2024-10-14 on): it never
// ends then, and the next request computes.
async function settles(work: Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), waitMs)));
  try {
    return await Promise.race([work.then(() => true, () => false), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The path as SvelteKit's router compares it: an address written with escapes it does not need is the same address. */
function addressOf(pathname: string): string {
  try {
    return pathname.split('%25').map(decodeURI).join('%25').replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());
  } catch {
    return pathname;
  }
}

function limitsOf(options: SitemapOptions<never>) {
  const maxUrls = options.maxUrls ?? sitemapLimits.urls;
  const maxBytes = options.maxBytes ?? sitemapLimits.bytes;
  if (!Number.isInteger(maxUrls) || maxUrls < 1 || maxUrls > sitemapLimits.urls) throw new TypeError(`maxUrls must be between 1 and ${sitemapLimits.urls}.`);
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > sitemapLimits.bytes) throw new TypeError(`maxBytes must be between 1 and ${sitemapLimits.bytes}.`);
  return { maxUrls, maxBytes };
}

async function build<E extends UrlEvent>(options: SitemapOptions<E>, event: E, origin: string, wanted: number): Promise<Built> {
  const { maxUrls, maxBytes } = limitsOf(options);
  const overhead = bytesOf(header) + bytesOf(footer);
  let index = 0;
  let count = 0;
  let size = 0;
  let chunks: string[] = [];
  const parts = new Map<number, string>();
  let kept = 0;
  const close = () => {
    const text = `${header}${chunks.join('')}${footer}`;
    if (index !== wanted && kept + text.length > keptCharacters) return;
    kept += text.length;
    parts.set(index, text);
  };
  const add = (block: string) => {
    const length = bytesOf(block);
    if (overhead + length > maxBytes) throw new TypeError('A single sitemap entry is larger than maxBytes.');
    if (index === 0 || count >= maxUrls || size + length > maxBytes) {
      if (index > 0) close();
      index++;
      count = 0;
      size = overhead;
      chunks = [];
    }
    count++;
    size += length;
    chunks.push(block);
  };
  // The first entry for a page wins: a static route, then the first dynamic entry with the same route and path.
  const seen = new Set<string>();
  const reserved = (options.reserved ?? []).map((path) => path.split('/').filter(Boolean)).filter((parts) => parts.length > 0);
  const emit = (entry: SitemapEntry) => {
    const match = matchEntry(options.routes, entry);
    const segments = entry.path.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment));
    if (reserved.some((parts) => parts.every((part, index) => segments[index] === part))) return;
    const key = keyOf(match);
    if (seen.has(key)) return;
    seen.add(key);
    for (const block of blocksOf(options.routes, origin, entry, match)) add(block);
  };
  for (const path of staticPaths(options.routes)) emit({ path });
  if (options.entries) for await (const entry of options.entries(event)) emit(entry);
  if (index > 0) close();
  return { total: index, parts };
}

const xmlHeaders = { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600, stale-while-revalidate=86400' };

/**
 * A SvelteKit GET handler for `src/routes/sitemap.xml/+server.ts`. Serves one `urlset` while the entries fit the
 * limits. Above 50,000 URLs or 50 MB uncompressed it serves a `sitemapindex` at the same URL and the parts at
 * `?part=1`, `?part=2` and so on; a part out of range answers 404. The handler keeps the result for a minute per
 * address and computes one at a time, so entries changed now show within a minute; other query parameters change
 * nothing. Add the path to `defineRoutes({ assets })` so it carries no `X-Robots-Tag`.
 */
export function sitemapHandler<E extends UrlEvent = UrlEvent>(options: SitemapOptions<E>): (event: E) => Promise<Response> {
  if (!options.routes.public.length && !options.entries) throw new TypeError('A sitemap needs public routes or entries.');
  limitsOf(options);
  const held = new Map<string, Built & { until: number }>();
  let running: Promise<unknown> | undefined;

  // The sitemap of an address, from what is held or computed now; a failure is not held.
  async function sitemapOf(event: E, origin: string, wanted: number): Promise<Built> {
    const key = `${event.url.origin}\n${origin}\n${addressOf(event.url.pathname)}`;
    for (;;) {
      const found = held.get(key);
      if (found && found.until > Date.now() && (wanted > found.total || found.parts.has(wanted))) return found;
      const other = running;
      if (!other) break;
      if (!(await settles(other)) && running === other) running = undefined;
    }
    const work = build(options, event, origin, wanted);
    const done = work.then(
      () => {},
      () => {},
    );
    running = done;
    try {
      const built = await work;
      held.delete(key);
      held.set(key, { ...built, until: Date.now() + keptMs });
      if (held.size > keptAddresses) held.delete(held.keys().next().value!);
      return built;
    } finally {
      if (running === done) running = undefined;
    }
  }

  return async (event) => {
    const origin = assertOrigin(typeof options.origin === 'function' ? options.origin(event) : options.origin);
    const raw = event.url.searchParams.get('part');
    const requested = raw === null ? null : /^[1-9][0-9]{0,6}$/.test(raw) ? Number(raw) : 0;
    if (requested === 0) return new Response(null, { status: 404 });
    const { total, parts: texts } = await sitemapOf(event, origin, requested ?? 1);
    const part = texts.get(requested ?? 1);
    if (requested === null && total > 1) {
      const base = new URL(event.url.pathname, origin).href;
      const parts = Array.from({ length: total }, (_value, index) => `<sitemap><loc>${escapeXml(`${base}?part=${index + 1}`)}</loc></sitemap>\n`);
      return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="${namespace}">\n${parts.join('')}</sitemapindex>\n`, { headers: xmlHeaders });
    }
    if (part === undefined) return new Response(null, { status: 404 });
    return new Response(part, { headers: xmlHeaders });
  };
}
