import { readdir, readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { sep } from 'node:path';

// SEO and GEO checks for a built product with public pages. Every check takes responses from a `SiteClient` and returns
// a list of problems (empty means it passes), so a test runner can print them and unit tests can feed fake sites.
// Lighthouse is imported only when `runLighthouse` runs, so importing this module needs nothing but Node.

export interface SiteResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface SiteClient {
  get(path: string, init?: { headers?: Record<string, string> }): Promise<SiteResponse>;
}

/**
 * A client for a server on `base`. `host` is sent as the Host header, which `fetch` cannot set: a server that
 * rejects every host but its public origin (421) is reached on `127.0.0.1` with `host: 'app.example'`.
 * Redirects are not followed.
 */
export function createSiteClient(options: { base: string; host?: string }): SiteClient {
  return {
    get(path, init = {}) {
      const url = new URL(path, options.base);
      const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
      return new Promise((resolve, reject) => {
        const request = send(url, { method: 'GET', headers: { ...(options.host ? { host: options.host } : {}), ...init.headers } }, (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => (body += chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }));
        });
        request.on('error', reject);
        request.end();
      });
    },
  };
}

export const header = (response: SiteResponse, name: string): string | undefined => {
  const value = response.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(', ') : value;
};

const cookiesOf = (response: SiteResponse): string[] => {
  const value = response.headers['set-cookie'];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
};

// ---------------------------------------------------------------------------------------------------------------------
// HTML

export interface PageInfo {
  lang?: string;
  title?: string;
  description?: string;
  canonical?: string;
  /** The content of `meta name="robots"`. */
  robots?: string;
  alternates: { hreflang: string; href: string }[];
  /** Text of every `h1`. */
  h1: string[];
  /** Visible text of `main`, whitespace collapsed; empty without a `main`. */
  mainText: string;
  /** `href` of every `a` element. */
  links: string[];
  /** Bodies of the `application/ld+json` blocks. */
  jsonLd: string[];
  /** Whether the page has a script element that runs (an inline or external script that is not a data block). */
  scripts: string[];
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (value: string) =>
  value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|([a-z]+));/gi, (all, hex?: string, dec?: string, named?: string) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : (entities[(named ?? '').toLowerCase()] ?? all),
  );
const stripTags = (html: string) => decode(html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const match of tag.replace(/^<[^\s>]+/, '').matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    result[match[1]!.toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return result;
}

/** Reads what the checks need from server-rendered HTML. It is written for well-formed SSR output, not for any HTML. */
export function parsePage(html: string): PageInfo {
  const info: PageInfo = { alternates: [], h1: [], mainText: '', links: [], jsonLd: [], scripts: [] };
  info.lang = attributes(/<html\b[^>]*>/i.exec(html)?.[0] ?? '').lang;
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  if (title !== undefined) info.title = stripTags(title);
  for (const match of html.matchAll(/<(meta|link)\b[^>]*>/gi)) {
    const attribute = attributes(match[0]);
    if (match[1]!.toLowerCase() === 'meta') {
      if (attribute.name?.toLowerCase() === 'description') info.description = attribute.content;
      if (attribute.name?.toLowerCase() === 'robots') info.robots = attribute.content;
    } else if (attribute.rel?.toLowerCase() === 'canonical') info.canonical = attribute.href;
    else if (attribute.rel?.toLowerCase() === 'alternate' && attribute.hreflang && attribute.href) info.alternates.push({ hreflang: attribute.hreflang, href: attribute.href });
  }
  for (const match of html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)) info.h1.push(stripTags(match[1]!));
  const main = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html)?.[1];
  if (main !== undefined) info.mainText = stripTags(main);
  for (const match of html.matchAll(/<a\b[^>]*>/gi)) {
    const href = attributes(match[0]).href;
    if (href !== undefined) info.links.push(href);
  }
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)) {
    const type = attributes(`<script ${match[1]}>`).type?.toLowerCase();
    if (type === 'application/ld+json') info.jsonLd.push(match[2]!);
    else if (!type || type === 'module' || type === 'text/javascript') info.scripts.push(match[2]!);
  }
  return info;
}

// ---------------------------------------------------------------------------------------------------------------------
// Responses

const isHtml = (response: SiteResponse) => /^text\/html\b/i.test(header(response, 'content-type') ?? '');

/**
 * A public page must be readable with JavaScript off and carry no robots restriction and no cookie: status 200, no
 * `X-Robots-Tag`, no robots meta, no `Set-Cookie`, `lang`, one `h1`, text in `main`, a title and a description.
 */
export function checkPublicPage(response: SiteResponse, where: string): string[] {
  const problems: string[] = [];
  if (response.status !== 200) problems.push(`${where}: status ${response.status}, expected 200`);
  if (header(response, 'x-robots-tag') !== undefined) problems.push(`${where}: X-Robots-Tag is "${header(response, 'x-robots-tag')}", expected none`);
  problems.push(...checkNoCookie(response, where));
  if (!isHtml(response)) return problems;
  const page = parsePage(response.body);
  if (page.robots !== undefined) problems.push(`${where}: meta robots is "${page.robots}", expected none`);
  if (!page.lang) problems.push(`${where}: <html> has no lang`);
  if (!page.title) problems.push(`${where}: no <title>`);
  if (!page.description) problems.push(`${where}: no meta description`);
  if (!page.canonical) problems.push(`${where}: no canonical link`);
  if (page.h1.length !== 1) problems.push(`${where}: ${page.h1.length} h1 elements, expected 1`);
  if (page.mainText === '') problems.push(`${where}: no text in <main> without JavaScript`);
  return problems;
}

/** A private response must be `noindex, nofollow` in its header and, for HTML, in its meta tag. */
export function checkPrivateResponse(response: SiteResponse, where: string): string[] {
  const problems: string[] = [];
  const tag = header(response, 'x-robots-tag');
  if (!/\bnoindex\b/i.test(tag ?? '') || !/\bnofollow\b/i.test(tag ?? '')) problems.push(`${where}: X-Robots-Tag is "${tag ?? 'missing'}", expected noindex, nofollow`);
  if (isHtml(response) && !/<meta\s+name="robots"\s+content="noindex, nofollow"\s*\/?>/i.test(response.body)) problems.push(`${where}: no robots meta tag`);
  return problems;
}

/** An anonymous response to a crawler must set no cookie. */
export function checkNoCookie(response: SiteResponse, where: string): string[] {
  return cookiesOf(response).map((cookie) => `${where}: sets the cookie "${cookie.split('=')[0]}"`);
}

const normalizeNonce = (value: string) => value.replace(/nonce-[A-Za-z0-9+/_=-]+/g, 'nonce-').replace(/nonce="[^"]*"/g, 'nonce=""');

/**
 * The leak test: a public route rendered for a signed-in visitor must equal the anonymous render, after nonces and the
 * CSP header are normalized, and neither may set a cookie or contain a marker of the signed-in context (`secrets`:
 * a name, an email, an id).
 */
export function checkNoLeak(anonymous: SiteResponse, signedIn: SiteResponse, where: string, secrets: readonly string[] = []): string[] {
  const problems = [...checkNoCookie(anonymous, `${where} (anonymous)`), ...checkNoCookie(signedIn, `${where} (signed in)`)];
  if (anonymous.status !== signedIn.status) problems.push(`${where}: status ${anonymous.status} anonymous, ${signedIn.status} signed in`);
  for (const name of ['content-type', 'content-language', 'cache-control', 'vary', 'content-security-policy', 'x-robots-tag']) {
    const a = normalizeNonce(header(anonymous, name) ?? '');
    const b = normalizeNonce(header(signedIn, name) ?? '');
    if (a !== b) problems.push(`${where}: header ${name} differs between the anonymous and the signed-in response`);
  }
  if (normalizeNonce(anonymous.body) !== normalizeNonce(signedIn.body)) problems.push(`${where}: the signed-in HTML differs from the anonymous HTML`);
  for (const secret of secrets) {
    if (signedIn.body.includes(secret) || JSON.stringify(signedIn.headers).includes(secret)) problems.push(`${where}: the signed-in response contains "${secret}"`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// robots.txt

export type CrawlerRule = 'allow' | 'deny';

interface RobotsGroup {
  agents: string[];
  disallow: string[];
}

function parseRobots(text: string): { groups: RobotsGroup[]; sitemaps: string[] } {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let current: RobotsGroup | undefined;
  let collecting = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#', 1)[0]!.trim();
    if (line === '') continue;
    const [key, ...rest] = line.split(':');
    const value = rest.join(':').trim();
    switch (key!.trim().toLowerCase()) {
      case 'user-agent':
        if (!current || !collecting) groups.push((current = { agents: [], disallow: [] }));
        current.agents.push(value.toLowerCase());
        collecting = true;
        break;
      case 'disallow':
        current?.disallow.push(value);
        collecting = false;
        break;
      case 'sitemap':
        sitemaps.push(value);
        break;
      default:
        collecting = false;
    }
  }
  return { groups, sitemaps };
}

export interface RobotsExpectation {
  /** Every token of the dated table, with its category. */
  agents: readonly { token: string; category: 'training' | 'search' | 'userFetch' }[];
  /** The configured policy with the Kit defaults filled in. */
  aiCrawlers: { training: CrawlerRule; search: CrawlerRule; userFetch: CrawlerRule; overrides?: Readonly<Record<string, CrawlerRule>> };
  /** The BFF API base. Default `/api`. */
  apiBase?: string;
  /** The absolute sitemap URL, or undefined when the product has no public pages. */
  sitemap?: string;
  /** False for a product with only signed-in pages: only `/api/` is disallowed. */
  publicPages: boolean;
}

/**
 * Checks a served robots.txt: `*` disallows only the API; with public pages every token of the table is allowed or
 * denied as configured (a per-token override wins over its category) and the sitemap line names the expected URL.
 * A private route is never listed as a Disallow, since a crawler that cannot fetch a page never sees its `noindex`.
 */
export function checkRobotsTxt(text: string, expectation: RobotsExpectation): string[] {
  const problems: string[] = [];
  const { groups, sitemaps } = parseRobots(text);
  const api = `${expectation.apiBase ?? '/api'}/`;
  const group = (token: string) => groups.find((candidate) => candidate.agents.includes(token.toLowerCase()));
  const star = group('*');
  if (!star) problems.push('robots.txt has no group for *');
  else if (star.disallow.length !== 1 || star.disallow[0] !== api) problems.push(`robots.txt: the * group disallows ${JSON.stringify(star.disallow)}, expected only ${api}`);
  const listed = groups.flatMap((candidate) => candidate.disallow.filter((path) => path !== '/' && path !== api));
  if (listed.length) problems.push(`robots.txt disallows ${listed.join(', ')}; private routes rely on noindex, not Disallow`);
  if (expectation.publicPages) {
    const overrides = new Map(Object.entries(expectation.aiCrawlers.overrides ?? {}).map(([token, rule]) => [token.toLowerCase(), rule]));
    for (const agent of expectation.agents) {
      const expected = overrides.get(agent.token.toLowerCase()) ?? expectation.aiCrawlers[agent.category];
      const found = group(agent.token);
      const actual: CrawlerRule | undefined = !found ? undefined : found.disallow.includes('/') ? 'deny' : 'allow';
      if (actual !== expected) problems.push(`robots.txt: ${agent.token} is ${actual ?? 'not listed'}, expected ${expected}`);
    }
    for (const [token, rule] of overrides) {
      if (expectation.agents.some((agent) => agent.token.toLowerCase() === token)) continue;
      const found = group(token);
      const actual = !found ? undefined : found.disallow.includes('/') ? 'deny' : 'allow';
      if (actual !== rule) problems.push(`robots.txt: ${token} is ${actual ?? 'not listed'}, expected ${rule}`);
    }
  } else if (groups.length !== 1) problems.push(`robots.txt has ${groups.length} groups, expected only *`);
  if (expectation.sitemap === undefined ? sitemaps.length > 0 : sitemaps.length !== 1 || sitemaps[0] !== expectation.sitemap) {
    problems.push(`robots.txt: Sitemap is ${JSON.stringify(sitemaps)}, expected ${expectation.sitemap === undefined ? 'none' : expectation.sitemap}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sitemap and hreflang

export interface SitemapUrl {
  loc: string;
  lastmod?: string;
  alternates: { hreflang: string; href: string }[];
}

export type ParsedSitemap = { kind: 'urlset'; urls: SitemapUrl[]; xhtmlNamespace: boolean } | { kind: 'index'; sitemaps: string[] };

/** Parses the sitemap or sitemap index the Kit generates (and any sitemap written with the same element layout). */
export function parseSitemap(xml: string): ParsedSitemap {
  if (/<sitemapindex\b/.test(xml)) return { kind: 'index', sitemaps: [...xml.matchAll(/<sitemap>\s*<loc>([^<]+)<\/loc>/g)].map((match) => decode(match[1]!)) };
  const bodies = xml.split('</url>').slice(0, -1).filter((part) => part.includes('<url>'));
  const urls = bodies.map((part) => {
    const body = part.slice(part.indexOf('<url>'));
    return {
      loc: decode(/<loc>([^<]+)<\/loc>/.exec(body)?.[1] ?? ''),
      lastmod: /<lastmod>([^<]+)<\/lastmod>/.exec(body)?.[1],
      alternates: [...body.matchAll(/<xhtml:link\b[^>]*>/g)].map((link) => {
        const attribute = attributes(link[0]);
        return { hreflang: attribute.hreflang ?? '', href: attribute.href ?? '' };
      }),
    };
  });
  return { kind: 'urlset', urls, xhtmlNamespace: /<urlset\b[^>]*xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/.test(xml) };
}

/**
 * Checks the sitemap URLs: every URL is public per `isPublic` (a path predicate from the product's route policy), on
 * the expected origin, listed once, and the document declares `xmlns:xhtml`.
 */
export function checkSitemap(sitemap: ParsedSitemap, options: { origin: string; isPublic: (pathname: string) => boolean; expected?: readonly string[] }): string[] {
  if (sitemap.kind !== 'urlset') return ['the sitemap is an index; check each part'];
  const problems: string[] = [];
  if (!sitemap.xhtmlNamespace) problems.push('sitemap: xmlns:xhtml is not declared');
  const seen = new Set<string>();
  for (const url of sitemap.urls) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url.loc);
    } catch {
      problems.push(`sitemap: "${url.loc}" is not a URL`);
      continue;
    }
    if (parsed.origin !== options.origin) problems.push(`sitemap: ${url.loc} is not on ${options.origin}`);
    if (!options.isPublic(parsed.pathname)) problems.push(`sitemap: ${url.loc} is not a public route`);
    if (seen.has(url.loc)) problems.push(`sitemap: ${url.loc} is listed twice`);
    seen.add(url.loc);
  }
  for (const loc of options.expected ?? []) if (!seen.has(loc)) problems.push(`sitemap: ${loc} is missing`);
  return problems;
}

export interface HreflangPage {
  /** The page's own URL. */
  url: string;
  alternates: readonly { hreflang: string; href: string }[];
}

/**
 * Every page of a set lists itself and every page it links to lists it back; `x-default` points into the set. Works on
 * the pages as rendered (head) and on the sitemap alike.
 */
export function checkHreflangReciprocity(pages: readonly HreflangPage[]): string[] {
  const problems: string[] = [];
  const byUrl = new Map(pages.map((page) => [page.url, page]));
  for (const page of pages) {
    const hrefs = page.alternates.filter((alternate) => alternate.hreflang !== 'x-default').map((alternate) => alternate.href);
    if (page.alternates.length > 0 && !hrefs.includes(page.url)) problems.push(`hreflang: ${page.url} does not list itself`);
    const tags = page.alternates.map((alternate) => alternate.hreflang);
    if (new Set(tags).size !== tags.length) problems.push(`hreflang: ${page.url} lists a hreflang twice`);
    for (const alternate of page.alternates) {
      const target = byUrl.get(alternate.href);
      if (!target) {
        problems.push(`hreflang: ${page.url} lists ${alternate.href}, which is not a page of the set`);
      } else if (alternate.hreflang !== 'x-default' && !target.alternates.some((back) => back.hreflang !== 'x-default' && back.href === page.url)) {
        problems.push(`hreflang: ${alternate.href} does not list ${page.url} back`);
      }
    }
    if (page.alternates.length > 0 && !tags.includes('x-default')) problems.push(`hreflang: ${page.url} has no x-default`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Crawling and redirects

async function fetchFollowing(client: SiteClient, origin: string, path: string): Promise<{ response: SiteResponse; visited: string[] }> {
  const visited = [path];
  let response = await client.get(path);
  for (let hops = 0; response.status >= 300 && response.status < 400 && hops < 5; hops++) {
    const location = header(response, 'location');
    if (!location) break;
    const target = new URL(location, new URL(visited.at(-1)!, origin));
    if (target.origin !== origin) break;
    visited.push(target.pathname + target.search);
    response = await client.get(visited.at(-1)!);
  }
  return { response, visited };
}

/**
 * Crawls the site as a crawler without JavaScript does: server-rendered HTML only, `<a href>` links only, same origin,
 * redirects followed. Returns the paths reached from `start`, redirect targets included.
 */
export async function crawl(client: SiteClient, options: { origin: string; start?: string; limit?: number }): Promise<Set<string>> {
  const reached = new Set<string>();
  const queue = [options.start ?? '/'];
  const limit = options.limit ?? 500;
  while (queue.length && reached.size < limit) {
    const path = queue.shift()!;
    if (reached.has(path)) continue;
    const { response, visited } = await fetchFollowing(client, options.origin, path);
    for (const entry of visited) reached.add(entry);
    if (response.status !== 200 || !isHtml(response)) continue;
    for (const href of parsePage(response.body).links) {
      let target: URL;
      try {
        target = new URL(href, new URL(visited.at(-1)!, options.origin));
      } catch {
        continue;
      }
      if (target.origin === options.origin) queue.push(target.pathname + target.search);
    }
  }
  return reached;
}

/** Paths in `expected` the crawl did not reach. */
export function checkReachable(reached: ReadonlySet<string>, expected: readonly string[]): string[] {
  return expected.filter((path) => !reached.has(path)).map((path) => `crawl: ${path} is not reachable through <a href> from the start page`);
}

/**
 * Every redirect answers its status (default 308, a previous slug; 307 for the negotiated redirect of an unprefixed
 * path) to the expected location.
 */
export async function checkRedirects(client: SiteClient, redirects: readonly { from: string; to: string; headers?: Record<string, string>; status?: 307 | 308 }[]): Promise<string[]> {
  const problems: string[] = [];
  for (const { from, to, headers, status = 308 } of redirects) {
    const response = await client.get(from, { headers });
    const location = header(response, 'location');
    if (response.status !== status || location !== to) problems.push(`redirect: ${from} answered ${response.status} to ${location ?? 'nowhere'}, expected ${status} to ${to}`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Build check

const routeModule = /^\+(layout|page)(?:\.server)?\.(?:ts|js)$/;
const ssrOff = /\bexport\s+const\s+ssr\s*=\s*false\b/;
const group = /^\([^()/]+\)$/;
const segmentsOfPattern = (pattern: string) => pattern.split('/').filter((segment) => segment !== '' && !group.test(segment));

/**
 * Finds `export const ssr = false` in a page or layout module that serves a public route: a crawler without JavaScript
 * would get an empty document. A `+page` module covers its own route, a `+layout` module every route below it (the
 * root layout covers all). `publicPatterns` are the public route patterns in SvelteKit syntax, `routes.public` of the
 * route table. Each problem names the module by its path under `routesDirectory`, with `/` separators on every platform
 * (a POSIX name keeps any backslash it contains).
 */
export async function findSsrDisabledPublicRoutes(options: { routesDirectory: string; publicPatterns: readonly string[] }): Promise<string[]> {
  const problems: string[] = [];
  const patterns = options.publicPatterns.map((pattern) => ({ pattern, segments: segmentsOfPattern(pattern) }));
  for (const entry of await readdir(options.routesDirectory, { recursive: true })) {
    const parts = entry.split(/[\\/]/);
    // Only Windows separators are rewritten: on POSIX a backslash is a valid name character and the entry stays as it is.
    const path = sep === '\\' ? entry.replaceAll('\\', '/') : entry;
    const file = parts.pop()!;
    const kind = routeModule.exec(file)?.[1];
    if (!kind || !ssrOff.test(await readFile(`${options.routesDirectory}/${entry}`, 'utf8'))) continue;
    const directory = parts.filter((segment) => !group.test(segment));
    for (const { pattern, segments } of patterns) {
      const covered = kind === 'page' ? segments.length === directory.length && directory.every((segment, index) => segments[index] === segment) : directory.every((segment, index) => segments[index] === segment);
      if (covered) problems.push(`${path}: ssr = false on the public route ${pattern}; public pages must render on the server`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Lighthouse

/** The part of a Lighthouse result the checks read. */
export interface LighthouseResult {
  categories: Record<string, { score: number | null; auditRefs: { id: string; weight: number }[] }>;
  audits: Record<string, { score: number | null; scoreDisplayMode?: string; numericValue?: number }>;
}

export const budgets = Object.freeze({ lcpMs: 2500, cls: 0.1, tbtMs: 200 });

/** LCP, CLS and TBT (the lab proxy for INP) against the budgets, for a mobile-profile run. */
export function checkPerformanceBudgets(result: LighthouseResult, where: string, limits: { lcpMs: number; cls: number; tbtMs: number } = budgets): string[] {
  const problems: string[] = [];
  const value = (id: string) => result.audits[id]?.numericValue;
  const check = (id: string, label: string, limit: number, unit: string) => {
    const measured = value(id);
    if (measured === undefined) problems.push(`${where}: Lighthouse did not report ${label}`);
    else if (measured > limit) problems.push(`${where}: ${label} is ${Math.round(measured * 1000) / 1000}${unit}, budget ${limit}${unit}`);
  };
  check('largest-contentful-paint', 'LCP', limits.lcpMs, ' ms');
  check('cumulative-layout-shift', 'CLS', limits.cls, '');
  check('total-blocking-time', 'TBT', limits.tbtMs, ' ms');
  return problems;
}

const applicable = (audit: LighthouseResult['audits'][string] | undefined) => audit !== undefined && audit.score !== null && audit.scoreDisplayMode !== 'notApplicable' && audit.scoreDisplayMode !== 'manual' && audit.scoreDisplayMode !== 'informative';

/** A public page scores 100 in the Lighthouse SEO category. */
export function checkLighthousePublic(result: LighthouseResult, where: string): string[] {
  const problems: string[] = [];
  const score = result.categories.seo?.score;
  if (score !== 1) {
    const failing = (result.categories.seo?.auditRefs ?? []).filter((ref) => applicable(result.audits[ref.id]) && result.audits[ref.id]!.score !== 1).map((ref) => ref.id);
    problems.push(`${where}: Lighthouse SEO score is ${score === null || score === undefined ? 'missing' : Math.round(score * 100)}, expected 100 (failing: ${failing.join(', ') || 'none listed'})`);
  }
  return problems;
}

/**
 * A private page passes every SEO audit except `is-crawlable`, which must fail: that proves the page is `noindex`
 * and nothing else about it is wrong.
 */
export function checkLighthousePrivate(result: LighthouseResult, where: string): string[] {
  const problems: string[] = [];
  const crawlable = result.audits['is-crawlable'];
  if (!crawlable || crawlable.score !== 0) problems.push(`${where}: is-crawlable should fail for a noindex page, score is ${crawlable?.score ?? 'missing'}`);
  for (const ref of result.categories.seo?.auditRefs ?? []) {
    if (ref.id === 'is-crawlable' || !applicable(result.audits[ref.id])) continue;
    if (result.audits[ref.id]!.score !== 1) problems.push(`${where}: SEO audit ${ref.id} fails`);
  }
  return problems;
}

export interface LighthouseRun {
  /** The remote debugging port of a running Chromium. */
  port: number;
  /** Defaults to the mobile profile the budgets are defined for. */
  formFactor?: 'mobile' | 'desktop';
}

/** Not a literal, so the build needs no Lighthouse types: the package is the product's, installed only to audit. */
const lighthouseModule: string = 'lighthouse';

/**
 * Runs Lighthouse (SEO and performance) against a page in a Chromium that listens on `port`. `lighthouse` is a dev
 * dependency of the product, imported here on first use; it needs Node 18.16 or later (version 12.8) or 22.19 (version 13).
 * Under Playwright, Node 22.17 cannot import it (a module loader assertion fixed in Node 22.18.0).
 */
export async function runLighthouse(url: string, run: LighthouseRun): Promise<LighthouseResult> {
  const module = (await import(lighthouseModule)) as unknown as { default: (url: string, flags: object) => Promise<{ lhr: LighthouseResult } | undefined> };
  const result = await module.default(url, {
    port: run.port,
    output: 'json',
    logLevel: 'error',
    onlyCategories: ['seo', 'performance'],
    formFactor: run.formFactor ?? 'mobile',
    screenEmulation: run.formFactor === 'desktop' ? { mobile: false, width: 1350, height: 940, deviceScaleFactor: 1, disabled: false } : undefined,
  });
  if (!result) throw new Error('Lighthouse returned no result.');
  return result.lhr;
}

/** Throws one error listing every problem; for scripts that are not run by a test framework. */
export function expectNoProblems(problems: readonly string[], label = 'SEO checks'): void {
  if (problems.length) throw new Error(`${label} failed:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
}
