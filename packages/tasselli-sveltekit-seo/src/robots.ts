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
  /** Per-token rules; they win over the categories and may name tokens outside the dated table. */
  overrides?: Readonly<Record<string, CrawlerRule>>;
}

/** Search and answer crawling and user fetches allowed, training denied. */
export const defaultAiCrawlers: Readonly<Required<Omit<AiCrawlerPolicy, 'overrides'>>> = Object.freeze({
  training: 'deny',
  search: 'allow',
  userFetch: 'allow',
});

export interface RobotsOptions {
  routes: RouteTable;
  /** Applied only when the product has public routes; a private-only product needs no AI rules. */
  aiCrawlers?: AiCrawlerPolicy;
  /** Absolute URL of the sitemap, built from the configured public origin (never the request Host). */
  sitemap?: string | URL;
}

const tokenPattern = /^[A-Za-z0-9_.-]{1,64}$/;

function rule(value: unknown, where: string): CrawlerRule {
  if (value !== 'allow' && value !== 'deny') throw new TypeError(`${where} must be "allow" or "deny".`);
  return value;
}

/** The robots.txt text for a route table and crawler policy. Invalid options throw. */
export function robotsTxt(options: RobotsOptions): string {
  const { routes } = options;
  const disallowApi = `Disallow: ${routes.apiBase}/`;
  const lines = ['User-agent: *', disallowApi];

  if (routes.public.length > 0) {
    const policy = { ...defaultAiCrawlers, ...options.aiCrawlers };
    const rules = new Map<string, CrawlerRule>();
    for (const agent of aiAgents.agents) rules.set(agent.token, rule(policy[agent.category], agent.category));
    for (const [token, value] of Object.entries(options.aiCrawlers?.overrides ?? {})) {
      if (!tokenPattern.test(token)) throw new TypeError(`"${token}" is not a valid user-agent token.`);
      rules.set(token, rule(value, `overrides.${token}`));
    }
    const denied = [...rules].filter(([, value]) => value === 'deny').map(([token]) => token).sort();
    const allowed = [...rules].filter(([, value]) => value === 'allow').map(([token]) => token).sort();
    lines.push('', `# AI crawlers, tokens checked on ${aiAgents.checked}`);
    if (allowed.length) lines.push('', ...allowed.map((token) => `User-agent: ${token}`), disallowApi);
    if (denied.length) lines.push('', ...denied.map((token) => `User-agent: ${token}`), 'Disallow: /');
  }

  if (options.sitemap !== undefined) {
    let url: URL;
    try {
      url = new URL(options.sitemap);
    } catch {
      throw new TypeError('sitemap must be an absolute URL.');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new TypeError('sitemap must be an http or https URL.');
    lines.push('', `Sitemap: ${url.href}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * A SvelteKit GET handler for `src/routes/robots.txt/+server.ts`. The text is built once, when the handler is
 * created, so invalid options fail at startup.
 */
export function robotsHandler(options: RobotsOptions): () => Response {
  const body = robotsTxt(options);
  return () =>
    new Response(body, {
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' },
    });
}
