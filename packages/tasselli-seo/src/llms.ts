import { assertOrigin, localizedPath, routeById } from './localize.ts';
import { routePolicy, type MessageFunction, type PathParams, type RouteTable } from './table.ts';

// llms.txt: an optional, community-proposed summary of the public site for language models, and Markdown alternates of
// content pages. Neither is a standard and neither promises ranking; the sitemap and JSON-LD stay the primary signals.

export interface LlmsLink {
  /** The id of a public route; the link is its URL in the file's locale. */
  route: string;
  params?: PathParams;
  title: MessageFunction;
  /** One line about the page. */
  description?: MessageFunction;
}

export interface LlmsSection {
  title: MessageFunction;
  links: readonly LlmsLink[];
}

export interface LlmsOutline {
  title: MessageFunction;
  /** One paragraph about the site. */
  summary?: MessageFunction;
  sections: readonly LlmsSection[];
}

export interface LlmsOptions<E extends { url: URL } = { url: URL }> {
  routes: RouteTable;
  /** The configured public origin, or a function of the request that reads it from the configuration. */
  origin: string | ((event: E) => string);
  outline: LlmsOutline;
}

function line(fn: MessageFunction, locale: string | null, where: string): string {
  const value = locale ? fn(undefined, { locale }) : fn();
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${where} produced no text.`);
  return value.replace(/\s+/g, ' ').trim();
}

const escapeLabel = (value: string) => value.replace(/[[\]\\]/g, '\\$&');

/** The text of llms.txt for a locale (null for a table without locales): a title, a summary and link sections. */
export function llmsTxt(options: Pick<LlmsOptions<never>, 'routes' | 'outline'>, origin: string, locale: string | null): string {
  const { routes, outline } = options;
  const out = [`# ${line(outline.title, locale, 'outline.title')}`];
  if (outline.summary) out.push('', `> ${line(outline.summary, locale, 'outline.summary')}`);
  for (const [sectionIndex, section] of outline.sections.entries()) {
    out.push('', `## ${line(section.title, locale, `sections[${sectionIndex}].title`)}`, '');
    for (const [linkIndex, link] of section.links.entries()) {
      const where = `sections[${sectionIndex}].links[${linkIndex}]`;
      const href = new URL(localizedPath(routes, link.route, locale, { params: link.params }), origin).href;
      // Checked as emitted: a URL parser must not have turned the link into another page.
      const policy = routePolicy(routes, new URL(href));
      if (policy.visibility !== 'public' || policy.alias || policy.id !== link.route) throw new TypeError(`${where} produced ${href}, which is not the public page "${link.route}".`);
      const description = link.description ? `: ${line(link.description, locale, `${where}.description`)}` : '';
      out.push(`- [${escapeLabel(line(link.title, locale, `${where}.title`))}](${href})${description}`);
    }
  }
  return `${out.join('\n')}\n`;
}

/**
 * The paths llms.txt is served at: `/llms.txt` (the base locale) and `/<locale>/llms.txt` for every locale. List them
 * in `defineRoutes({ assets })` so they carry no `X-Robots-Tag`.
 */
export function llmsPaths(routes: RouteTable): string[] {
  return ['/llms.txt', ...(routes.locales ?? []).map((locale) => `/${locale}/llms.txt`)];
}

/**
 * A SvelteKit GET handler for `llms.txt`. Under `/<locale>/llms.txt` it answers in that locale; at `/llms.txt` in the
 * base locale; at any other path (`/xx/llms.txt` for a locale the table does not have) 404. It never reads a cookie or
 * `Accept-Language`, so the answer is the same for every visitor. Unknown links (a route id that does not exist) throw
 * when the handler is created.
 */
export function llmsHandler<E extends { url: URL } = { url: URL }>(options: LlmsOptions<E>): (event: E) => Response {
  for (const section of options.outline.sections) for (const link of section.links) routeById(options.routes, link.route);
  return (event) => {
    const { routes } = options;
    if (!llmsPaths(routes).includes(event.url.pathname)) return new Response(null, { status: 404, headers: { 'cache-control': 'private, no-store' } });
    const origin = assertOrigin(typeof options.origin === 'function' ? options.origin(event) : options.origin);
    const first = event.url.pathname.split('/')[1] ?? '';
    const locale = routes.locales ? (routes.locales.includes(first) ? first : (routes.baseLocale ?? routes.locales[0]!)) : null;
    const headers: Record<string, string> = { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' };
    if (locale) headers['content-language'] = locale;
    return new Response(llmsTxt(options, origin, locale), { headers });
  };
}

/** The `link rel="alternate"` of a Markdown rendition of a page: `/en/docs/setup` to `/en/docs/setup.md`. */
export function markdownAlternate(path: string, origin?: string): { rel: 'alternate'; type: 'text/markdown'; href: string } {
  if (!path.startsWith('/') || /[?#]/.test(path)) throw new TypeError('markdownAlternate takes a path such as /en/docs/setup.');
  const file = path.length > 1 ? `${path.replace(/\/$/, '')}.md` : '/index.md';
  return { rel: 'alternate', type: 'text/markdown', href: origin === undefined ? file : new URL(file, assertOrigin(origin)).href };
}

/** A Markdown response for the `.md` rendition of a page, made from the same source as its HTML. */
export function markdownResponse(markdown: string, options: { locale?: string } = {}): Response {
  const headers: Record<string, string> = { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'public, max-age=3600' };
  if (options.locale) headers['content-language'] = options.locale;
  return new Response(markdown, { headers });
}
