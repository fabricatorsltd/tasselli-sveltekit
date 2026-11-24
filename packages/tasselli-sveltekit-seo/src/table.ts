// Route indexing policy: which URLs search and answer engines may index. Private is the default and fails closed:
// anything not declared public, and everything under the BFF API base, is private.

export type Visibility = 'public' | 'private';

/**
 * A Paraglide message function, typed structurally so the package has no Paraglide dependency. Called with
 * `(undefined, { locale })`; a catalog that lacks the key makes it return something that is not a slug, which fails
 * at definition.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MessageFunction = { bivarianceHack(inputs?: any, options?: { locale?: any }): string }['bivarianceHack'];

/** Per-locale text from a message function, or from a plain record (tests, products without Paraglide). */
export type LocalizedText = MessageFunction | Readonly<Record<string, string>>;

/** A public route with a stable id and, optionally, translated path segments. */
export interface PublicRouteEntry {
  /** Stable name used by `localizedPath`, `alternates` and the sitemap. Defaults to `path`. */
  id?: string;
  /** SvelteKit route pattern, as in a plain string entry. */
  path: string;
  /**
   * The translation of the route's leading literal segments, per locale: `preise` for `/pricing`, or
   * `rechtliches/datenschutz` for `/legal/privacy`. Segments after the first dynamic one are kept. Needs `localized`.
   */
  slug?: LocalizedText;
  /**
   * Previous slugs per locale, comma separated (`preisliste, tarife`). A request to an alias is answered 308 to the
   * current URL by `publicRedirect`.
   */
  aliases?: MessageFunction | Readonly<Record<string, string | readonly string[]>>;
}

export interface RoutesConfig {
  /** Visibility of every route not listed. Only `private` is accepted: an unlisted page is never indexed. */
  default?: 'private';
  /**
   * Public route patterns in SvelteKit route syntax: `/`, `/pricing`, `/blog/[slug]`, `/docs/[...rest]`,
   * `/[[optional]]/x`, `/items/[id=int]`, `/x-[a]-[b]`, escapes such as `[x+3a]`. Each one is the id of the route
   * that serves the page; route groups such as `(public)` are ignored on both sides. A request is public only when
   * SvelteKit serves it with that route (`event.route.id`), so a more specific private route (`/blog/new` next to
   * `/blog/[slug]`) or a failing matcher (`[id=int]` for `/items/abc`) keeps it private.
   */
  public?: readonly (string | PublicRouteEntry)[];
  /**
   * Public URLs start with one of these locales (`/de/pricing`); an unprefixed URL is not public (it is answered 308
   * by `publicRedirect`). `baseLocale` (default: the first locale) is the `x-default` and the fallback of the redirect.
   */
  localized?: { locales: readonly string[]; baseLocale?: string };
  /**
   * Exact paths of machine-readable files served to everyone and never localized, such as `/robots.txt`,
   * `/sitemap.xml` and `/llms.txt`. Public, so they carry no `X-Robots-Tag`; not pages, so never in the sitemap.
   */
  assets?: readonly string[];
  /** The BFF API base. Always private, and the only path robots.txt disallows. Defaults to `/api`. */
  apiBase?: string;
}

/** A public route after its slugs are resolved. Segment lists never contain a slash. */
export interface PublicRoute {
  readonly id: string;
  readonly pattern: string;
  /** The leading literal segments of the pattern (route groups dropped). */
  readonly prefix: readonly string[];
  /** The rest of the pattern, starting with `/`, or an empty string. */
  readonly tail: string;
  /** The leading segments in each locale: the translation, or `prefix` when the route is not translated. */
  readonly slugs: Readonly<Record<string, readonly string[]>>;
  /** Previous slugs per locale. */
  readonly aliases: Readonly<Record<string, readonly (readonly string[])[]>>;
  readonly translated: boolean;
}

export interface RouteTable {
  readonly default: 'private';
  /** The public route patterns. */
  readonly public: readonly string[];
  readonly routes: readonly PublicRoute[];
  readonly locales: readonly string[] | undefined;
  readonly baseLocale: string | undefined;
  readonly assets: readonly string[];
  readonly apiBase: string;
}

type Matcher = {
  route: PublicRoute;
  /** Null for a table without locales. */
  locale: string | null;
  alias: boolean;
  prefix: readonly string[];
  test: Compiled;
  /** The pattern as matched: the locale's slugs and the tail. */
  shape: string;
};
const matchersOf = new WeakMap<RouteTable, readonly Matcher[]>();

export interface RoutePolicy {
  visibility: Visibility;
  /** The public pattern that matched, or null for a private URL. */
  route: string | null;
  /** The id of the public route that matched, or null. */
  id: string | null;
  /** The locale prefix of a localized public URL, or null. */
  locale: string | null;
  /** True when the URL carries a previous slug: the response is a 308 to the current URL. */
  alias: boolean;
  /** The path after the route's leading segments (`/first-post` for `/de/blog/first-post`), as sent. */
  rest: string;
}

const groupSegment = /^\([^()/]+\)$/;
const name = '[A-Za-z_][A-Za-z0-9_]*';
// Whole-segment forms: [...rest], [[optional]], each with an optional matcher (=int), which only narrows what
// SvelteKit routes, so it is ignored here.
const restSegment = new RegExp(`^\\[\\.\\.\\.${name}(?:=${name})?\\]$`);
const optionalSegment = new RegExp(`^\\[\\[${name}(?:=${name})?\\]\\]$`);
// Parameters inside a segment ([slug], x-[slug], [a]-[b]) and SvelteKit escapes ([x+2f], [u+00e9]).
const inlineToken = new RegExp(`\\[(?:(${name})(?:=${name})?|x\\+([0-9a-fA-F]{2})|u\\+([0-9a-fA-F]{4,6}))\\]`, 'g');

/** `literal` is set for a segment without parameters or escapes. */
type Part = { kind: 'segment'; test: (segment: string) => boolean; literal?: string } | { kind: 'optional' } | { kind: 'rest' };

interface Compiled {
  parts: readonly Part[];
  /** True when the pattern matches exactly these segments. */
  test: (segments: readonly string[]) => boolean;
  /** True when the pattern matches some path that starts with these segments. */
  covers: (segments: readonly string[]) => boolean;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function segmentPart(pattern: string, segment: string): Part {
  let source = '';
  let last = 0;
  let parameters = 0;
  for (const match of segment.matchAll(inlineToken)) {
    source += escapeRegExp(segment.slice(last, match.index));
    if (match[1]) {
      source += '[^/]+?';
      parameters++;
    } else {
      source += escapeRegExp(String.fromCodePoint(parseInt(match[2] ?? match[3]!, 16)));
    }
    last = match.index + match[0].length;
  }
  const rest = segment.slice(last);
  const literals = segment.replace(inlineToken, '');
  if (/[[\]()]/.test(literals)) throw new TypeError(`Route pattern "${pattern}" has an unsupported segment "${segment}".`);
  source += escapeRegExp(rest);
  if (parameters === 0 && source === escapeRegExp(segment)) return { kind: 'segment', test: (value) => value === segment, literal: segment };
  const regex = new RegExp(`^${source}$`, 'u');
  return { kind: 'segment', test: (value) => regex.test(value) };
}

function compile(pattern: string): Compiled {
  if (!pattern.startsWith('/')) throw new TypeError(`Route pattern "${pattern}" must start with /.`);
  const parts: Part[] = [];
  for (const segment of pattern.split('/').slice(1)) {
    if (segment === '' || groupSegment.test(segment)) continue;
    if (restSegment.test(segment)) parts.push({ kind: 'rest' });
    else if (optionalSegment.test(segment)) parts.push({ kind: 'optional' });
    else parts.push(segmentPart(pattern, segment));
  }
  // With `prefix`, reaching the end of the segments is a match: the rest of the pattern can always be filled.
  const match = (index: number, segments: readonly string[], at: number, prefix: boolean): boolean => {
    if (prefix && at === segments.length) return true;
    if (index === parts.length) return at === segments.length;
    const part = parts[index]!;
    switch (part.kind) {
      case 'segment':
        return at < segments.length && part.test(segments[at]!) && match(index + 1, segments, at + 1, prefix);
      case 'optional':
        return (at < segments.length && match(index + 1, segments, at + 1, prefix)) || match(index + 1, segments, at, prefix);
      case 'rest':
        for (let end = segments.length; end >= at; end--) if (match(index + 1, segments, end, prefix)) return true;
        return false;
    }
  };
  return { parts, test: (segments) => match(0, segments, 0, false), covers: (segments) => match(0, segments, 0, true) };
}

/**
 * True when some path may match both patterns. Conservative: two parameters are assumed to share a value, and a
 * parameter and a literal share one when the parameter's shape accepts the literal.
 */
function mayOverlap(a: readonly Part[], b: readonly Part[]): boolean {
  const skippable = (parts: readonly Part[], from: number) => parts.slice(from).every((part) => part.kind !== 'segment');
  const unify = (x: Part, y: Part) => {
    const xl = x.kind === 'segment' ? x.literal : undefined;
    const yl = y.kind === 'segment' ? y.literal : undefined;
    if (xl !== undefined && yl !== undefined) return xl === yl;
    if (xl !== undefined) return y.kind !== 'segment' || y.test(xl);
    if (yl !== undefined) return x.kind !== 'segment' || x.test(yl);
    return true;
  };
  const walk = (i: number, j: number): boolean => {
    if (i === a.length) return skippable(b, j);
    if (j === b.length) return skippable(a, i);
    const x = a[i]!;
    const y = b[j]!;
    if (x.kind !== 'segment' && walk(i + 1, j)) return true;
    if (y.kind !== 'segment' && walk(i, j + 1)) return true;
    if (x.kind === 'rest' && y.kind === 'rest') return false;
    if (!unify(x, y)) return false;
    return walk(x.kind === 'rest' ? i : i + 1, y.kind === 'rest' ? j : j + 1);
  };
  return walk(0, 0);
}

// SvelteKit's route order, ported from sort.js of @sveltejs/kit 3.2.0: a URL two public patterns match is matched
// to the one SvelteKit would pick, so `/about` wins over `/[page]` and `/docs/api` over `/docs/[...rest]`.
type SortPart = { type: 'static' | 'required' | 'optional' | 'rest'; content: string; matched: boolean };
const emptyPart: SortPart = { type: 'static', content: '', matched: false };

function sortParts(segment: string): SortPart[] {
  const parts: SortPart[] = [];
  let i = 0;
  while (i <= segment.length) {
    const start = segment.indexOf('[', i);
    if (start === -1) {
      parts.push({ type: 'static', content: segment.slice(i), matched: false });
      break;
    }
    parts.push({ type: 'static', content: segment.slice(i, start), matched: false });
    const type = segment[start + 1] === '[' ? 'optional' : segment[start + 1] === '.' ? 'rest' : 'required';
    const delimiter = type === 'optional' ? ']]' : ']';
    const end = segment.indexOf(delimiter, start);
    const content = segment.slice(start, (i = end + delimiter.length));
    parts.push({ type, content, matched: content.includes('=') });
  }
  return parts;
}

function sortStatic(a: string, b: string): number {
  for (let i = 0; ; i++) {
    if (a[i] !== b[i]) {
      if (a[i] === undefined) return 1;
      if (b[i] === undefined) return -1;
      return a[i]! < b[i]! ? -1 : 1;
    }
  }
}

/** Negative when SvelteKit tries route id `a` before `b`. Both without route groups. */
function compareRouteIds(a: string, b: string): number {
  const split = (id: string) =>
    id
      .replace(/\[\[[^\]]+\]\](?!$)/g, '')
      .slice(1)
      .split('/')
      .filter(Boolean)
      .map(sortParts);
  const segmentsA = split(a);
  const segmentsB = split(b);
  for (let i = 0; i < Math.max(segmentsA.length, segmentsB.length); i++) {
    const segmentA = segmentsA[i] ?? [emptyPart];
    const segmentB = segmentsB[i] ?? [emptyPart];
    for (let j = 0; j < Math.max(segmentA.length, segmentB.length); j++) {
      const x = segmentA[j];
      const y = segmentB[j];
      if (j % 2 === 1) {
        if (!x) return -1;
        if (!y) return 1;
        const nextA = segmentA[j + 1]!.content || segmentsA[i + 1]?.[0]!.content;
        const nextB = segmentB[j + 1]!.content || segmentsB[i + 1]?.[0]!.content;
        if (x.type === 'rest' && y.type === 'rest') {
          if (nextA && nextB) continue;
          if (nextA) return -1;
          if (nextB) return 1;
        }
        if (x.type === 'rest') return nextA && !nextB ? -1 : 1;
        if (y.type === 'rest') return nextB && !nextA ? 1 : -1;
        if (x.matched !== y.matched) return x.matched ? -1 : 1;
        if (x.type !== y.type) {
          if (x.type === 'required') return -1;
          if (y.type === 'required') return 1;
        }
      } else if (x!.content !== y!.content) {
        if (x === emptyPart) return -1;
        if (y === emptyPart) return 1;
        return sortStatic(x!.content, y!.content);
      }
    }
  }
  return a < b ? 1 : a > b ? -1 : 0;
}

/** A route id without its route groups and empty segments: `/(public)/blog/[slug]` is `/blog/[slug]`, `/(app)` is `/`. */
export function normalizeRouteId(id: string): string {
  return `/${id.split('/').filter((segment) => segment !== '' && !groupSegment.test(segment)).join('/')}`;
}

/** True when the route SvelteKit chose for a request is the declared pattern. Unknown (null) never is. */
export function servedBy(routeId: string | null | undefined, pattern: string): boolean {
  return typeof routeId === 'string' && normalizeRouteId(routeId) === normalizeRouteId(pattern);
}

const localePattern = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const slugSegment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const pathPattern = /^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;

/** The leading literal segments of a pattern and the rest of it. */
function splitPattern(pattern: string): { prefix: string[]; tail: string } {
  if (!pattern.startsWith('/')) throw new TypeError(`Route pattern "${pattern}" must start with /.`);
  const segments = pattern.split('/').slice(1).filter((segment) => segment !== '' && !groupSegment.test(segment));
  let literals = 0;
  while (literals < segments.length && !segments[literals]!.includes('[')) literals++;
  const prefix = segments.slice(0, literals);
  for (const segment of prefix) {
    if (/[()\]]/.test(segment)) throw new TypeError(`Route pattern "${pattern}" has an unsupported segment "${segment}".`);
  }
  const rest = segments.slice(literals);
  return { prefix, tail: rest.length ? `/${rest.join('/')}` : '' };
}

function slugSegments(value: unknown, where: string): string[] {
  if (typeof value !== 'string') throw new TypeError(`${where} must be a string.`);
  const segments = value.split('/');
  if (!segments.every((segment) => slugSegment.test(segment))) {
    throw new TypeError(`${where} ("${value}") must be lowercase letters, digits and single hyphens, with / between segments.`);
  }
  return segments;
}

function slugFor(source: LocalizedText, locale: string, where: string): string {
  const value = typeof source === 'function' ? source(undefined, { locale }) : source[locale];
  if (value === undefined) throw new TypeError(`${where} has no value.`);
  return value;
}

function aliasesFor(source: NonNullable<PublicRouteEntry['aliases']>, locale: string, where: string): string[][] {
  const value = typeof source === 'function' ? source(undefined, { locale }) : source[locale];
  if (value === undefined) return [];
  const list = typeof value === 'string' ? value.split(',').map((item) => item.trim()).filter(Boolean) : [...value];
  return list.map((item) => slugSegments(item, where));
}

function resolveRoute(entry: string | PublicRouteEntry, locales: readonly string[] | undefined): PublicRoute {
  const config = typeof entry === 'string' ? { path: entry } : entry;
  const { prefix, tail } = splitPattern(config.path);
  const id = config.id ?? config.path;
  if (typeof id !== 'string' || id === '' || /\s/.test(id)) throw new TypeError(`Route id "${String(id)}" must be a string without whitespace.`);
  const translated = config.slug !== undefined;
  const aliased = config.aliases !== undefined;
  if ((translated || aliased) && !locales) throw new TypeError(`Route "${id}" has a slug or aliases but the table is not localized.`);
  if (aliased && !translated) throw new TypeError(`Route "${id}" has aliases without a slug.`);
  if (translated && prefix.length === 0) throw new TypeError(`Route "${id}" has no leading literal segment to translate.`);
  const slugs: Record<string, readonly string[]> = {};
  const aliases: Record<string, readonly (readonly string[])[]> = {};
  for (const locale of locales ?? ['']) {
    const where = `Slug of route "${id}" in "${locale}"`;
    slugs[locale] = translated ? slugSegments(slugFor(config.slug!, locale, where), where) : prefix;
    aliases[locale] = aliased ? aliasesFor(config.aliases!, locale, `Alias of route "${id}" in "${locale}"`) : [];
  }
  return Object.freeze({
    id,
    pattern: config.path,
    prefix: Object.freeze(prefix),
    tail,
    slugs: Object.freeze(slugs),
    aliases: Object.freeze(aliases),
    translated,
  });
}

/** Problems with the slug map of a route table: collisions per locale and, with `reserved`, private paths. */
function slugProblems(table: RouteTable, reserved: readonly string[] = []): string[] {
  const problems: string[] = [];
  const reservedSegments = reserved.map((path) => ({ path, parts: path.split('/').filter(Boolean) })).filter(({ parts }) => parts.length > 0);
  // In route space (what reroute serves and what an unprefixed URL is): a dynamic pattern such as /[page] or
  // /blog/[slug] covers /login or /blog/new although no literal segment says so.
  for (const route of reservedSegments.length ? table.routes : []) {
    const routeSpace = compile(`/${route.prefix.join('/')}${route.tail}`);
    for (const { path, parts } of reservedSegments) {
      if (routeSpace.covers(parts)) problems.push(`Route "${route.id}" (${route.pattern}) covers the private path ${path}.`);
    }
  }
  for (const locale of table.locales ?? ['']) {
    const seen = new Map<string, string>();
    const label = locale ? `"${locale}"` : 'the table';
    const claim = (route: PublicRoute, segments: readonly string[], kind: string) => {
      const key = `${segments.join('/')}|${route.tail}`;
      const holder = seen.get(key);
      if (holder !== undefined) problems.push(`${kind} of route "${route.id}" in ${label} (/${segments.join('/')}) collides with ${holder}.`);
      else seen.set(key, `${kind} of route "${route.id}"`);
      // Untranslated segments were checked in route space above.
      if (!reservedSegments.length || segments.join('/') === route.prefix.join('/')) return;
      const localized = compile(`/${segments.join('/')}${route.tail}`);
      for (const { path, parts } of reservedSegments) {
        if (localized.covers(parts)) problems.push(`${kind} of route "${route.id}" in ${label} (/${segments.join('/')}) matches the private path ${path}.`);
      }
    };
    for (const route of table.routes) claim(route, route.slugs[locale]!, 'The slug');
    for (const route of table.routes) for (const alias of route.aliases[locale]!) claim(route, alias, 'An alias');
  }
  return problems;
}

/**
 * Declares the indexing policy once. Invalid patterns, locales, slugs (not lowercase and URL-safe, missing in a
 * locale, colliding per locale) or API base throw at definition.
 */
export function defineRoutes(config: RoutesConfig = {}): RouteTable {
  if (config.default !== undefined && config.default !== 'private') throw new TypeError('The default visibility can only be private.');
  const apiBase = config.apiBase ?? '/api';
  if (!pathPattern.test(apiBase)) throw new TypeError(`apiBase "${apiBase}" must be a path such as /api.`);
  const locales = config.localized?.locales;
  if (config.localized && (!locales?.length || locales.some((locale) => !localePattern.test(locale)) || new Set(locales).size !== locales.length)) {
    throw new TypeError('localized.locales must list distinct locale tags.');
  }
  const baseLocale = config.localized ? (config.localized.baseLocale ?? locales![0]!) : undefined;
  if (baseLocale !== undefined && !locales!.includes(baseLocale)) throw new TypeError('localized.baseLocale must be one of the locales.');
  const routes = (config.public ?? []).map((entry) => resolveRoute(entry, locales));
  const patterns = routes.map((route) => route.pattern);
  if (new Set(patterns).size !== patterns.length) throw new TypeError('Public route patterns contain duplicates.');
  if (new Set(routes.map((route) => route.id)).size !== routes.length) throw new TypeError('Public route ids contain duplicates.');
  const assets = [...(config.assets ?? [])];
  for (const asset of assets) {
    if (!pathPattern.test(asset)) throw new TypeError(`Asset path "${asset}" must be an exact path such as /llms.txt.`);
    if (asset === apiBase || asset.startsWith(`${apiBase}/`)) throw new TypeError(`Asset path "${asset}" is under the API base, which is always private.`);
  }
  const table: RouteTable = Object.freeze({
    default: 'private' as const,
    public: Object.freeze(patterns),
    routes: Object.freeze(routes),
    locales: locales ? Object.freeze([...locales]) : undefined,
    baseLocale,
    assets: Object.freeze(assets),
    apiBase,
  });
  const problems = slugProblems(table);
  if (problems.length) throw new TypeError(`The slug map is invalid: ${problems.join(' ')}`);
  // Current slugs and previous ones in one order: a previous slug is literal, so it outranks a dynamic pattern such as
  // /[page] (/de/preisliste is the alias, not a page called preisliste). The table refuses an alias equal to a slug.
  const matchers: Matcher[] = [];
  for (const alias of [false, true]) {
    for (const route of routes) {
      const test = tailTest(route);
      for (const locale of locales ?? [null]) {
        const key = locale ?? '';
        for (const prefix of alias ? route.aliases[key]! : [route.slugs[key]!]) matchers.push({ route, locale, alias, prefix, test, shape: `/${prefix.join('/')}${route.tail}` });
      }
    }
  }
  matchers.sort((x, y) => compareRouteIds(x.shape, y.shape) || Number(x.alias) - Number(y.alias));
  const ordered = [...routes].sort((x, y) => compareRouteIds(routeSpace(x), routeSpace(y)));
  refuseMatcherOverlaps(ordered.map((route) => ({ route, shape: routeSpace(route) })));
  for (const locale of locales ?? []) refuseMatcherOverlaps(matchers.filter((matcher) => matcher.locale === locale && !matcher.alias));
  matchersOf.set(table, Object.freeze(matchers));
  routesInOrder.set(table, Object.freeze(ordered));
  return table;
}

const routeSpace = (route: PublicRoute) => `/${route.prefix.join('/')}${route.tail}`;
const routesInOrder = new WeakMap<RouteTable, readonly PublicRoute[]>();

/**
 * Without a route id the policy takes the first pattern that matches in SvelteKit's order. That is the route
 * SvelteKit serves unless a matcher refuses the segment and SvelteKit falls through to a later pattern, which the
 * policy cannot see. So a pattern with a matcher may not come before another public pattern it overlaps.
 */
function refuseMatcherOverlaps(list: readonly { route: PublicRoute; shape: string }[]): void {
  for (const [index, first] of list.entries()) {
    if (!/\[[^\]]*=/.test(first.shape)) continue;
    for (const later of list.slice(index + 1)) {
      if (later.route === first.route) continue;
      if (mayOverlap(compile(first.shape).parts, compile(later.shape).parts)) {
        throw new TypeError(`Public routes "${first.route.id}" (${first.shape}) and "${later.route.id}" (${later.shape}) overlap and the first has a matcher, so which one serves a URL cannot be known without running it. Drop the matcher or make the patterns disjoint.`);
      }
    }
  }
}

/**
 * Checks the slug map of a table again and returns every problem (an empty list means it is sound). The table
 * already refuses collisions when defined; `reserved` adds the product's private path prefixes, such as `/login` or
 * `/account/settings`, which no public pattern may cover: not a slug, and not a dynamic segment either (`/[page]`
 * covers `/login`, `/blog/[slug]` covers `/blog/new`).
 */
export function slugMapCheck(routes: RouteTable, options: { reserved?: readonly string[] } = {}): string[] {
  return slugProblems(routes, options.reserved);
}

const privatePolicy: RoutePolicy = Object.freeze({ visibility: 'private', route: null, id: null, locale: null, alias: false, rest: '' });

// Decoded the way SvelteKit decodes a path before routing, so /%61pi/state is seen as /api/state.
function decoded(raw: string): string | null {
  try {
    return raw.split('%25').map(decodeURI).join('%25');
  } catch {
    return null;
  }
}

/** A request event, or the part of one the policy reads. SvelteKit's `RequestEvent` and load events are one. */
export interface PolicyEvent {
  /** Only the path is read, so `page.url` from `$app/state` fits too. */
  url: { readonly pathname: string };
  /** The route SvelteKit chose. A public URL is public only if this is its pattern; null is private. */
  route: { id: string | null };
}

const pathOf = (event: PolicyEvent | URL | string) => (typeof event === 'string' ? event : event instanceof URL ? event.pathname : event.url.pathname);
// The object form always decides a request: an event without a route (plain JavaScript) counts as an unknown route.
const routeOf = (event: PolicyEvent | URL | string) => (typeof event === 'object' && !(event instanceof URL) ? { id: event.route?.id ?? null } : undefined);

/**
 * True when the route with this id is the asset's own route: every segment is the asset's literal segment, except a
 * first segment that holds a locale of the table, which may be a plain parameter (`/[locale]/llms.txt`). A private
 * dynamic route such as `/[username]` never serves an asset publicly.
 */
function servesAsset(routes: RouteTable, routeId: string, segments: readonly string[]): boolean {
  const id = normalizeRouteId(routeId).split('/').slice(1).filter(Boolean);
  if (id.length !== segments.length || id.length === 0) return false;
  return id.every((segment, index) => {
    if (!segment.includes('[')) return segment === segments[index];
    const localeSlot = index === 0 && index < id.length - 1 && routes.locales?.includes(segments[0]!) === true;
    return localeSlot && new RegExp(`^\\[${name}(?:=${name})?\\]$`).test(segment);
  });
}

/**
 * Segments of a path, or null for a path with an empty segment or a dot segment (`.`, `..`), which a URL parser
 * would resolve into another path. A trailing slash is ignored. Applied to the decoded path, it also refuses `%2e`.
 */
function segmentsOf(pathname: string): string[] | null {
  if (!pathname.startsWith('/')) return null;
  const trimmed = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  const segments = trimmed === '/' ? [] : trimmed.slice(1).split('/');
  return segments.some((segment) => segment === '' || segment === '.' || segment === '..') ? null : segments;
}

/**
 * The matching pattern: with a route id, the one SvelteKit served among all that match; without one, the first in
 * SvelteKit's order.
 */
function matchSegments(routes: RouteTable, segments: readonly string[], locale: string | null, served: { id: string | null } | undefined) {
  const matchers = matchersOf.get(routes);
  if (!matchers) throw new TypeError('routePolicy needs a route table from defineRoutes.');
  for (const matcher of matchers) {
    if (matcher.locale !== locale || segments.length < matcher.prefix.length) continue;
    if (!matcher.prefix.every((segment, index) => segments[index] === segment)) continue;
    if (!matcher.test.test(segments.slice(matcher.prefix.length))) continue;
    if (served && !servedBy(served.id, matcher.route.pattern)) continue;
    return matcher;
  }
  return null;
}

/**
 * The policy of one request. The URL path is decoded as SvelteKit decodes it before routing; a path that does not
 * decode, has an empty segment (`//x`) or a dot segment, or matches no declared pattern is private. A trailing slash
 * is ignored. In a localized table the path after the locale is matched against that locale's slugs only:
 * `/de/pricing` is private when `pricing` is `preise` in German.
 *
 * Pass the request event (or a load event): its `route.id` must then be the matched pattern, groups aside, or the
 * request is private. That is the route SvelteKit serves after `reroute`, so a private route that is more specific than
 * a public pattern, or a matcher that refuses the segment, keeps the request private; an unknown route (`null`) is
 * private too. An asset path is public only when its route can serve that exact path and is not a catch-all. A `URL`
 * or a path string gives the policy of the URL's shape only, which is what `reroute` and the sitemap need; it is not a
 * decision about a request.
 */
export function routePolicy(routes: RouteTable, event: PolicyEvent | URL | string): RoutePolicy {
  const raw = pathOf(event);
  const served = routeOf(event);
  const pathname = decoded(raw);
  if (pathname === null) return privatePolicy;
  if (pathname === routes.apiBase || pathname.startsWith(`${routes.apiBase}/`)) return privatePolicy;
  let segments = segmentsOf(pathname);
  if (!segments) return privatePolicy;
  if (routes.assets.includes(pathname)) {
    if (served && (served.id === null || !servesAsset(routes, served.id, segments))) return privatePolicy;
    return Object.freeze({ visibility: 'public', route: pathname, id: pathname, locale: null, alias: false, rest: '' });
  }
  let locale: string | null = null;
  if (routes.locales) {
    if (!segments.length || !routes.locales.includes(segments[0]!)) return privatePolicy;
    locale = segments[0]!;
    segments = segments.slice(1);
  }
  const matcher = matchSegments(routes, segments, locale, served);
  if (!matcher) return privatePolicy;
  // The tail as sent: the same segment count as the decoded path, since decoding never adds a slash.
  const sent = segmentsOf(raw) ?? [];
  const rest = sent.slice(sent.length - (segments.length - matcher.prefix.length));
  return {
    visibility: 'public',
    route: matcher.route.pattern,
    id: matcher.route.id,
    locale,
    alias: matcher.alias,
    rest: rest.length ? `/${rest.join('/')}` : '',
  };
}

const tailTests = new WeakMap<PublicRoute, Compiled>();
const tailTest = (route: PublicRoute) => {
  let test = tailTests.get(route);
  if (!test) tailTests.set(route, (test = compile(route.tail === '' ? '/' : route.tail)));
  return test;
};

/**
 * Matches a path in route space (no locale prefix, untranslated), the shape of a route pattern and of a sitemap
 * entry. Returns the route and the path after its leading segments, or null for a path no public route covers
 * (including one with a dot segment). Like `routePolicy` with a URL, this is the URL's shape only: which route serves
 * the path is known only to SvelteKit, per request.
 */
export function matchPublicPath(routes: RouteTable, path: string): { route: PublicRoute; rest: string } | null {
  return publicPathCandidates(routes, path)[0] ?? null;
}

/** Every public route a route-space path matches, in SvelteKit's order. */
export function publicPathCandidates(routes: RouteTable, path: string): { route: PublicRoute; rest: string }[] {
  const pathname = decoded(path);
  const segments = pathname === null ? null : segmentsOf(pathname);
  if (!segments || pathname === routes.apiBase || pathname!.startsWith(`${routes.apiBase}/`)) return [];
  const sent = segmentsOf(path) ?? [];
  const found: { route: PublicRoute; rest: string }[] = [];
  for (const route of routesInOrder.get(routes) ?? routes.routes) {
    if (segments.length < route.prefix.length || !route.prefix.every((segment, index) => segments[index] === segment)) continue;
    if (tailTest(route).test(segments.slice(route.prefix.length))) {
      const rest = sent.slice(route.prefix.length);
      found.push({ route, rest: rest.length ? `/${rest.join('/')}` : '' });
    }
  }
  return found;
}

export const robotsDirective = 'noindex, nofollow';

/** Response headers for a policy: `X-Robots-Tag: noindex, nofollow` for a private route, none for a public one. */
export function robotsHeaders(policy: RoutePolicy): Record<string, string> {
  return policy.visibility === 'private' ? { 'X-Robots-Tag': robotsDirective } : {};
}

/** The robots meta tag for an HTML page under a policy, or an empty string for a public route. */
export function robotsMeta(policy: RoutePolicy): string {
  return policy.visibility === 'private' ? `<meta name="robots" content="${robotsDirective}">` : '';
}

export type PathParams = Readonly<Record<string, string | readonly string[] | undefined>>;

const restParam = new RegExp(`^\\[\\.\\.\\.(${name})(?:=${name})?\\]$`);
const optionalParam = new RegExp(`^\\[\\[(${name})(?:=${name})?\\]\\]$`);

function oneValue(value: string | readonly string[] | undefined, parameter: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') throw new TypeError(`Parameter "${parameter}" takes one value.`);
  return notDot(value, parameter);
}

/** `.` and `..` are kept as is by encodeURIComponent and resolved away by every URL parser. */
function notDot(value: string, parameter: string): string {
  if (value === '.' || value === '..') throw new TypeError(`Parameter "${parameter}" cannot be a dot segment ("${value}").`);
  return value;
}

/**
 * The part of a route's path after its leading literal segments, built from parameter values and percent-encoded;
 * an empty string or a path starting with `/`. A missing required parameter, and a value (or a segment of a rest
 * value) that is `.` or `..`, throws.
 */
export function tailPath(route: PublicRoute, params: PathParams = {}): string {
  const out: string[] = [];
  for (const segment of route.tail.split('/').slice(1)) {
    const rest = restParam.exec(segment);
    if (rest) {
      const value = params[rest[1]!];
      const parts = value === undefined ? [] : typeof value === 'string' ? value.split('/') : [...value];
      out.push(...parts.filter((part) => part !== '').map((part) => encodeURIComponent(notDot(part, rest[1]!))));
      continue;
    }
    const optional = optionalParam.exec(segment);
    if (optional) {
      const value = oneValue(params[optional[1]!], optional[1]!);
      if (value !== undefined) out.push(encodeURIComponent(value));
      continue;
    }
    out.push(
      segment.replace(inlineToken, (_token, parameter: string | undefined, short: string | undefined, long: string | undefined) => {
        if (parameter) {
          const value = oneValue(params[parameter], parameter);
          if (value === undefined) throw new TypeError(`Route "${route.id}" needs the parameter "${parameter}".`);
          return encodeURIComponent(value);
        }
        return encodeURIComponent(String.fromCodePoint(parseInt(short ?? long!, 16)));
      }),
    );
  }
  return out.length ? `/${out.join('/')}` : '';
}
