// Route indexing policy: which URLs search and answer engines may index. Private is the default and fails closed:
// anything not declared public, and everything under the BFF API base, is private.

export type Visibility = 'public' | 'private';

export interface RoutesConfig {
  /** Visibility of every route not listed. Only `private` is accepted: an unlisted page is never indexed. */
  default?: 'private';
  /**
   * Public route patterns in SvelteKit route syntax: `/`, `/pricing`, `/blog/[slug]`, `/docs/[...rest]`,
   * `/[[optional]]/x`. Route groups such as `(public)` are ignored, so a route id can be pasted as is.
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
const paramSegment = /^\[(\.\.\.)?([A-Za-z_][A-Za-z0-9_]*)\]$|^\[\[([A-Za-z_][A-Za-z0-9_]*)\]\]$/;
const literalSegment = /^[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/;

type Part = { kind: 'literal'; value: string } | { kind: 'param' } | { kind: 'optional' } | { kind: 'rest' };

function compile(pattern: string): (segments: readonly string[]) => boolean {
  if (!pattern.startsWith('/')) throw new TypeError(`Route pattern "${pattern}" must start with /.`);
  const parts: Part[] = [];
  for (const segment of pattern.split('/').slice(1)) {
    if (segment === '' || groupSegment.test(segment)) continue;
    const param = paramSegment.exec(segment);
    if (param) parts.push(param[1] ? { kind: 'rest' } : param[3] ? { kind: 'optional' } : { kind: 'param' });
    else if (literalSegment.test(segment) && !segment.includes('[') && !segment.includes(']')) parts.push({ kind: 'literal', value: segment });
    else throw new TypeError(`Route pattern "${pattern}" has an unsupported segment "${segment}".`);
  }
  const match = (index: number, segments: readonly string[], at: number): boolean => {
    if (index === parts.length) return at === segments.length;
    const part = parts[index]!;
    switch (part.kind) {
      case 'literal':
        return segments[at] === part.value && match(index + 1, segments, at + 1);
      case 'param':
        return at < segments.length && match(index + 1, segments, at + 1);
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
 * The policy of one request, from its URL path. Paths are matched as sent: a path with an empty segment (`//x`) or
 * outside the declared patterns is private. A trailing slash is ignored.
 */
export function routePolicy(routes: RouteTable, event: { url: URL } | URL | string): RoutePolicy {
  const pathname = typeof event === 'string' ? event : event instanceof URL ? event.pathname : event.url.pathname;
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
