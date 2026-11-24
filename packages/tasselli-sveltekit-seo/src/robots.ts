import type { RouteTable } from './policy.ts';

// robots.txt from the route policy and the AI crawler policy. Private routes are never listed as Disallow: a crawler
// that may not fetch a page never sees its noindex. Only the API base is disallowed for every agent.

export type CrawlerCategory = 'training' | 'search' | 'userFetch';
export type CrawlerRule = 'allow' | 'deny';

export interface AiAgent {
  token: string;
  vendor: string;
  category: CrawlerCategory;
  /** Where the vendor documents the token. */
  source: string;
  /** What the token cannot guarantee, for the product's documentation. */
  note?: string;
}

/**
 * AI crawler tokens as each vendor documents them, checked on the given date. General search crawlers (Googlebot,
 * Applebot) are not listed: they follow the `*` group, and their AI use is governed by the Google-Extended and
 * Applebot-Extended tokens.
 */
export const aiAgents: Readonly<{ checked: string; agents: readonly Readonly<AiAgent>[] }> = Object.freeze({
  checked: '2026-11-20',
  agents: Object.freeze([
    { token: 'GPTBot', vendor: 'OpenAI', category: 'training', source: 'developers.openai.com/api/docs/bots' },
    { token: 'OAI-SearchBot', vendor: 'OpenAI', category: 'search', source: 'developers.openai.com/api/docs/bots' },
    { token: 'ChatGPT-User', vendor: 'OpenAI', category: 'userFetch', source: 'developers.openai.com/api/docs/bots', note: 'robots.txt may not apply' },
    { token: 'ClaudeBot', vendor: 'Anthropic', category: 'training', source: 'support.claude.com, article 8896518' },
    { token: 'Claude-SearchBot', vendor: 'Anthropic', category: 'search', source: 'support.claude.com, article 8896518' },
    { token: 'Claude-User', vendor: 'Anthropic', category: 'userFetch', source: 'support.claude.com, article 8896518' },
    { token: 'Google-Extended', vendor: 'Google', category: 'training', source: 'developers.google.com, Google common crawlers', note: 'a control token, not a crawler; also governs Gemini grounding' },
    { token: 'Applebot-Extended', vendor: 'Apple', category: 'training', source: 'support.apple.com/en-us/119829', note: 'a control token, not a crawler' },
    { token: 'PerplexityBot', vendor: 'Perplexity', category: 'search', source: 'docs.perplexity.ai/guides/bots' },
    { token: 'Perplexity-User', vendor: 'Perplexity', category: 'userFetch', source: 'docs.perplexity.ai/guides/bots', note: 'generally ignores robots.txt' },
    { token: 'CCBot', vendor: 'Common Crawl', category: 'training', source: 'commoncrawl.org/ccbot' },
    { token: 'meta-externalagent', vendor: 'Meta', category: 'training', source: 'developers.facebook.com, web crawlers', note: 'serves training and indexing' },
    { token: 'meta-webindexer', vendor: 'Meta', category: 'search', source: 'developers.facebook.com, web crawlers' },
    { token: 'meta-externalfetcher', vendor: 'Meta', category: 'userFetch', source: 'developers.facebook.com, web crawlers', note: 'may bypass robots.txt' },
  ].map((agent) => Object.freeze(agent as AiAgent))),
});

export interface AiCrawlerPolicy {
  training?: CrawlerRule;
  search?: CrawlerRule;
  userFetch?: CrawlerRule;
  /**
   * Per-token rules; they win over the categories and may name tokens outside the dated table. Tokens match the
   * table case-insensitively, as crawlers match them.
   */
  overrides?: Readonly<Record<string, CrawlerRule>>;
}

/** Search and answer crawling and user fetches allowed, training denied. */
export const defaultAiCrawlers: Readonly<Required<Omit<AiCrawlerPolicy, 'overrides'>>> = Object.freeze({
  training: 'deny',
  search: 'allow',
  userFetch: 'allow',
});

export interface RobotsOptions<E extends { url: URL } = { url: URL }> {
  routes: RouteTable;
  /** Applied only when the product has public routes; a private-only product needs no AI rules. */
  aiCrawlers?: AiCrawlerPolicy;
  /**
   * Absolute URL of the sitemap, built from the configured public origin (never the request Host). A function reads
   * the origin from the configuration per request (on Workers the bindings only exist per request); its answer is
   * validated then, and the text is cached per answer.
   */
  sitemap?: string | URL | ((event: E) => string | URL);
}

const tokenPattern = /^[A-Za-z0-9_.-]{1,64}$/;

function rule(value: unknown, where: string): CrawlerRule {
  if (value !== 'allow' && value !== 'deny') throw new TypeError(`${where} must be "allow" or "deny".`);
  return value;
}

/** The robots.txt text for a route table and crawler policy. Invalid options throw. */
export function robotsTxt(options: RobotsOptions<never>): string {
  const { routes } = options;
  const sitemap = options.sitemap;
  if (typeof sitemap === 'function') throw new TypeError('robotsTxt needs the sitemap URL itself; use robotsHandler for a function.');
  const disallowApi = `Disallow: ${routes.apiBase}/`;
  const lines = ['User-agent: *', disallowApi];

  for (const key of Object.keys(options.aiCrawlers ?? {})) {
    if (!['training', 'search', 'userFetch', 'overrides'].includes(key)) throw new TypeError(`aiCrawlers.${key} is not a known setting.`);
  }
  if (routes.public.length > 0) {
    const policy = { ...defaultAiCrawlers, ...options.aiCrawlers };
    // Keyed by lower case: robots.txt matches user-agent tokens case-insensitively.
    const rules = new Map<string, { token: string; rule: CrawlerRule }>();
    for (const agent of aiAgents.agents) rules.set(agent.token.toLowerCase(), { token: agent.token, rule: rule(policy[agent.category], agent.category) });
    const overridden = new Set<string>();
    for (const [token, value] of Object.entries(options.aiCrawlers?.overrides ?? {})) {
      if (!tokenPattern.test(token)) throw new TypeError(`"${token}" is not a valid user-agent token.`);
      const key = token.toLowerCase();
      if (overridden.has(key)) throw new TypeError(`overrides name "${token}" twice, in different case.`);
      overridden.add(key);
      rules.set(key, { token: rules.get(key)?.token ?? token, rule: rule(value, `overrides.${token}`) });
    }
    const denied = [...rules.values()].filter((entry) => entry.rule === 'deny').map((entry) => entry.token).sort();
    const allowed = [...rules.values()].filter((entry) => entry.rule === 'allow').map((entry) => entry.token).sort();
    lines.push('', `# AI crawlers, tokens checked on ${aiAgents.checked}`);
    if (allowed.length) lines.push('', ...allowed.map((token) => `User-agent: ${token}`), disallowApi);
    if (denied.length) lines.push('', ...denied.map((token) => `User-agent: ${token}`), 'Disallow: /');
  }

  if (sitemap !== undefined) {
    let url: URL;
    try {
      url = new URL(sitemap);
    } catch {
      throw new TypeError('sitemap must be an absolute URL.');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('sitemap must be an http or https URL.');
    lines.push('', `Sitemap: ${url.href}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * A SvelteKit GET handler for `src/routes/robots.txt/+server.ts`. With a fixed sitemap URL the text is built once, when
 * the handler is created, so invalid options fail at startup; with a function it is built per distinct answer.
 */
export function robotsHandler<E extends { url: URL } = { url: URL }>(options: RobotsOptions<E>): (event?: E) => Response {
  const headers = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' };
  const { sitemap } = options;
  if (typeof sitemap !== 'function') {
    const body = robotsTxt({ ...options, sitemap });
    return () => new Response(body, { headers });
  }
  // Validates every option except the sitemap now.
  robotsTxt({ ...options, sitemap: undefined });
  const cache = new Map<string, string>();
  return (event) => {
    if (!event) throw new TypeError('This robots handler reads the sitemap URL from the request event.');
    const href = String(sitemap(event));
    let body = cache.get(href);
    if (body === undefined) {
      body = robotsTxt({ ...options, sitemap: href });
      if (cache.size >= 8) cache.clear();
      cache.set(href, body);
    }
    return new Response(body, { headers });
  };
}
