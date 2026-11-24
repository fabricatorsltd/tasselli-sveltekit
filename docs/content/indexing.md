# Keep private pages out of search and AI answers

`@fabricatorsltd/tasselli-sveltekit-seo` makes indexing a declared policy per route. Every route is private unless the
product declares it public. Private responses carry `X-Robots-Tag: noindex, nofollow` and HTML pages the matching
meta tag; `robots.txt` disallows only the API. The package is isomorphic, Workers-safe and depends on no other Kit
package.

```sh
npm install --save-exact @fabricatorsltd/tasselli-sveltekit-seo@0.1.0-pre.3
```

## Declare the policy: `/policy`

```ts
// src/lib/routes.ts
import { defineRoutes } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';

export const routes = defineRoutes(); // a product with only signed-in pages: everything private

export const publicRoutes = defineRoutes({
  public: ['/', '/pricing', '/blog/[slug]', '/docs/[...rest]'],
  localized: { locales: ['en', 'de'] }, // optional: public URLs start with a locale, as /de/pricing
});
```

| Option | Default | Rule |
| --- | --- | --- |
| `default` | `'private'` | The only accepted value: an unlisted page is never indexed |
| `public` | none | SvelteKit route syntax: literal segments, `[param]`, `[[optional]]`, `[...rest]`; route groups such as `(marketing)` are ignored, so a route id can be used as is |
| `localized` | off | `{ locales }`: a public URL must start with one of them; an unprefixed URL is private |
| `apiBase` | `/api` | Always private, even under a catch-all public pattern, and the only path `robots.txt` disallows |

Invalid patterns, duplicate patterns, malformed locales or API base throw when `defineRoutes` runs, so a mistake
fails at startup.

`routePolicy(routes, event)` returns `{ visibility, route, locale }` for a request (it also accepts a `URL` or a
path). Paths are matched as sent and case-sensitively; a trailing slash is ignored, and a path with an empty segment
(`//pricing`) is private.

## Apply it to every response

Apply the policy in the server hook, to every response it produces, including error answers such as the 503 for an
invalid configuration:

```ts
// src/hooks.server.ts
import { robotsHeaders, robotsMeta, routePolicy } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';
import { routes } from './lib/routes';

export const handle: Handle = async ({ event, resolve }) => {
  const policy = routePolicy(routes, event);
  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%robots%', robotsMeta(policy)),
  });
  for (const [name, value] of Object.entries(robotsHeaders(policy))) response.headers.set(name, value);
  return response;
};
```

Put `%robots%` in the `<head>` of `src/app.html`. `robotsHeaders(policy)` returns `{ 'X-Robots-Tag': 'noindex,
nofollow' }` for a private route and nothing for a public one; `robotsMeta(policy)` returns the meta tag or an empty
string. The header also covers JSON and other non-HTML responses, which a meta tag cannot. Files in `static/` are
served before the hook runs; add the header at the proxy if they need it. A later release applies the policy inside
the Kit's `createHandle`.

Private routes are deliberately not listed as `Disallow` in `robots.txt`: a crawler that may not fetch a page never
sees its `noindex` and can still index the bare URL.

## Serve robots.txt: `/robots`

```ts
// src/routes/robots.txt/+server.ts
import { robotsHandler } from '@fabricatorsltd/tasselli-sveltekit-seo/robots';
import { routes } from '../../lib/routes';

export const GET = robotsHandler({ routes, sitemap: 'https://app.example/sitemap.xml' });
```

A product with only private routes gets:

```text
User-agent: *
Disallow: /api/
```

A product with public routes also gets one group per AI crawler token. The default allows search and answer crawlers
and fetches made on behalf of a user, and denies training crawlers:

```ts
robotsHandler({ routes, aiCrawlers: { training: 'deny', search: 'allow', userFetch: 'allow' } }); // the default
robotsHandler({ routes, aiCrawlers: { training: 'allow' } });                                     // a category
robotsHandler({ routes, aiCrawlers: { overrides: { 'Google-Extended': 'allow', Bytespider: 'deny' } } }); // tokens
```

A token override wins over its category and may name a token outside the dated table. Allowed tokens get the same
rules as `*` (only the API disallowed); denied tokens get `Disallow: /`. `sitemap` must be an absolute URL built from
the configured public origin, never from the request `Host`. The text is built when the handler is created, so
invalid options fail at startup; the response is `text/plain` with `Cache-Control: public, max-age=3600`.
`robotsTxt(options)` returns the text without a handler.

## The AI crawler table

`aiAgents` is the dated table the rules come from (`aiAgents.checked` is the date it was verified against each
vendor's documentation). Each entry has `token`, `vendor`, `category` (`training`, `search` or `userFetch`),
`source` and, where it matters, a `note`:

| Vendor | Training | Search or answer index | Fetch on behalf of a user |
| --- | --- | --- | --- |
| OpenAI | `GPTBot` | `OAI-SearchBot` | `ChatGPT-User` |
| Anthropic | `ClaudeBot` | `Claude-SearchBot` | `Claude-User` |
| Google | `Google-Extended` | | |
| Apple | `Applebot-Extended` | | |
| Perplexity | | `PerplexityBot` | `Perplexity-User` |
| Common Crawl | `CCBot` | | |
| Meta | `meta-externalagent` | `meta-webindexer` | `meta-externalfetcher` |

What a product should know before changing the defaults:

- General search crawlers (Googlebot, Applebot) are not in the table and follow the `*` group. `Google-Extended` and
  `Applebot-Extended` are control tokens, not crawlers. Google documents that `Google-Extended` also governs Gemini
  grounding, so denying it under the training default can reduce how Gemini answers cite the site; a product that
  wants those citations allows the token.
- `meta-externalagent` serves training and indexing; the default denies it, while `meta-webindexer` stays allowed.
- `ChatGPT-User`, `Perplexity-User` and `meta-externalfetcher` may not follow robots.txt: `userFetch: 'deny'` holds
  only when enforced at the CDN or WAF, which the Kit does not provide.
- Vendors add and rename agents; the Kit refreshes the table in its own releases.
