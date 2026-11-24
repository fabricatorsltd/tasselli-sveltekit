// Route indexing policy: which URLs search and answer engines may index. Private is the default and fails closed:
// anything not declared public, and everything under the BFF API base, is private.

export type Visibility = 'public' | 'private';

export interface RoutesConfig {
  /** Visibility of every route not listed. Only `private` is accepted: an unlisted page is never indexed. */
  default?: 'private';
  /**
   * Public route patterns in SvelteKit route syntax: `/`, `/pricing`, `/blog/[slug]`, `/docs/[...rest]`,
   * `/[[optional]]/x`, `/items/[id=int]`, `/x-[a]-[b]`, escapes such as `[x+3a]`. Route groups such as `(public)`
   * are ignored, so a route id can be pasted as is. Matchers are not run: `[id=int]` matches any segment.
   */
  public?: readonly string[];
  /** Public URLs start with one of these locales (`/de/pricing`); an unprefixed URL is not public. */
  localized?: { locales: readonly string[] };
  /** The BFF API base. Always private, and the only path robots.txt disallows. Defaults to `/api`. */
  apiBase?: string;
}

export interface RouteTable {
  readonly default: 'private';
  readonly public: readonly string[];
  readonly locales: readonly string[] | undefined;
  readonly apiBase: string;
}

type Matcher = { pattern: string; test: (segments: readonly string[]) => boolean };
const matchersOf = new WeakMap<RouteTable, readonly Matcher[]>();

export interface RoutePolicy {
  visibility: Visibility;
  /** The public pattern that matched, or null for a private URL. */
  route: string | null;
  /** The locale prefix of a localized public URL, or null. */
  locale: string | null;
}

const groupSegment = /^\([^()/]+\)$/;
const name = '[A-Za-z_][A-Za-z0-9_]*';
// Whole-segment forms: [...rest], [[optional]], each with an optional matcher (=int), which only narrows what
// SvelteKit routes, so it is ignored here.
const restSegment = new RegExp(`^\\[\\.\\.\\.${name}(?:=${name})?\\]$`);
const optionalSegment = new RegExp(`^\\[\\[${name}(?:=${name})?\\]\\]$`);
// Parameters inside a segment ([slug], x-[slug], [a]-[b]) and SvelteKit escapes ([x+2f], [u+00e9]).
const inlineToken = new RegExp(`\\[(?:(${name})(?:=${name})?|x\\+([0-9a-fA-F]{2})|u\\+([0-9a-fA-F]{4,6}))\\]`, 'g');

type Part = { kind: 'segment'; test: (segment: string) => boolean } | { kind: 'optional' } | { kind: 'rest' };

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
  if (parameters === 0 && source === escapeRegExp(segment)) return { kind: 'segment', test: (value) => value === segment };
  const regex = new RegExp(`^${source}$`, 'u');
  return { kind: 'segment', test: (value) => regex.test(value) };
}

function compile(pattern: string): (segments: readonly string[]) => boolean {
  if (!pattern.startsWith('/')) throw new TypeError(`Route pattern "${pattern}" must start with /.`);
  const parts: Part[] = [];
  for (const segment of pattern.split('/').slice(1)) {
    if (segment === '' || groupSegment.test(segment)) continue;
    if (restSegment.test(segment)) parts.push({ kind: 'rest' });
    else if (optionalSegment.test(segment)) parts.push({ kind: 'optional' });
    else parts.push(segmentPart(pattern, segment));
  }
  const match = (index: number, segments: readonly string[], at: number): boolean => {
    if (index === parts.length) return at === segments.length;
    const part = parts[index]!;
    switch (part.kind) {
      case 'segment':
        return at < segments.length && part.test(segments[at]!) && match(index + 1, segments, at + 1);
      case 'optional':
        return (at < segments.length && match(index + 1, segments, at + 1)) || match(index + 1, segments, at);
      case 'rest':
        for (let end = segments.length; end >= at; end--) if (match(index + 1, segments, end)) return true;
        return false;
    }
  };
  return (segments) => match(0, segments, 0);
}

const localePattern = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Declares the indexing policy once. Invalid patterns, locales or API base throw at definition. */
export function defineRoutes(config: RoutesConfig = {}): RouteTable {
  if (config.default !== undefined && config.default !== 'private') throw new TypeError('The default visibility can only be private.');
  const apiBase = config.apiBase ?? '/api';
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(apiBase)) throw new TypeError(`apiBase "${apiBase}" must be a path such as /api.`);
  const patterns = [...(config.public ?? [])];
  if (new Set(patterns).size !== patterns.length) throw new TypeError('Public route patterns contain duplicates.');
  const locales = config.localized?.locales;
  if (config.localized && (!locales?.length || locales.some((locale) => !localePattern.test(locale)) || new Set(locales).size !== locales.length)) {
    throw new TypeError('localized.locales must list distinct locale tags.');
  }
  const table: RouteTable = Object.freeze({
    default: 'private' as const,
    public: Object.freeze(patterns),
    locales: locales ? Object.freeze([...locales]) : undefined,
    apiBase,
  });
  matchersOf.set(table, Object.freeze(patterns.map((pattern) => ({ pattern, test: compile(pattern) }))));
  return table;
}

const privatePolicy: RoutePolicy = Object.freeze({ visibility: 'private', route: null, locale: null });

/**
 * The policy of one request, from its URL path, decoded as SvelteKit decodes it before routing. A path that does not
 * decode, has an empty segment (`//x`) or matches no declared pattern is private. A trailing slash is ignored.
 */
export function routePolicy(routes: RouteTable, event: { url: URL } | URL | string): RoutePolicy {
  const raw = typeof event === 'string' ? event : event instanceof URL ? event.pathname : event.url.pathname;
  // Decoded the way SvelteKit decodes a path before routing, so /%61pi/state is seen as /api/state.
  let pathname: string;
  try {
    pathname = raw.split('%25').map(decodeURI).join('%25');
  } catch {
    return privatePolicy;
  }
  if (!pathname.startsWith('/')) return privatePolicy;
  if (pathname === routes.apiBase || pathname.startsWith(`${routes.apiBase}/`)) return privatePolicy;
  const trimmed = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  let segments = trimmed === '/' ? [] : trimmed.slice(1).split('/');
  if (segments.includes('')) return privatePolicy;
  let locale: string | null = null;
  if (routes.locales) {
    if (!segments.length || !routes.locales.includes(segments[0]!)) return privatePolicy;
    locale = segments[0]!;
    segments = segments.slice(1);
  }
  const matchers = matchersOf.get(routes);
  if (!matchers) throw new TypeError('routePolicy needs a route table from defineRoutes.');
  const matched = matchers.find((matcher) => matcher.test(segments));
  return matched ? { visibility: 'public', route: matched.pattern, locale } : privatePolicy;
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
