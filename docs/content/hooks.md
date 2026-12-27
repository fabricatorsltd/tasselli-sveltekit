# Wire the server hooks

`@tasselli/sveltekit-bff/hooks` gives the server handle every response needs. Product hooks compose
after it.

```ts
// src/hooks.server.ts
import { sequence } from '@sveltejs/kit/hooks';
import { getRequestEvent } from '$app/server';
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { usePresentation } from '@tasselli/sveltekit-presentation/time';
import { paraglideMiddleware } from './lib/paraglide/server.js';
import { routes } from './lib/routes';
import { config } from './lib/server/bff';

usePresentation(() => getRequestEvent().locals.presentation);

export const handle = sequence(createHandle({ config, routes, paraglide: { middleware: paraglideMiddleware } }), productHandle);
export const handleError = createHandleError();
```

```ts
// src/app.d.ts
import type { HandleLocals } from '@tasselli/sveltekit-bff/hooks';

declare global {
  namespace App {
    interface Error { traceId?: string }
    interface Locals extends HandleLocals {}
  }
}
```

## What the handle does

For every request, in order:

1. Starts the trace (`locals.trace`); `trace: { trust }` continues a trusted proxy's trace.
2. Evaluates the indexing policy of `routes` (default: every route private).
3. Reads the configuration. When it is invalid, it logs the issues with the trace id and answers 503
   `Bff.InvalidConfiguration`: the JSON envelope under the API base, the error page elsewhere.
4. Checks the host against the public origin and answers 421 when it differs. Sub-requests made with
   `event.fetch` from a load are built by SvelteKit, carry no Host header and are not checked.
   With [`crossOriginWrites`](#writes-from-another-origin) it then refuses a write from another origin with 403.
   In a localized route table it then answers the public redirects: an unprefixed public path gets a 307 (the locale
   is negotiated) and a previous slug a 308, each only when the route SvelteKit chose is the public pattern
   ([public pages](public-pages.md)). A request is public when its URL matches a public pattern and `event.route.id`
   is that pattern; anything else, an unknown route included, is private.
5. Resolves the presentation (`locals.presentation`): the UI locale from Paraglide (or the `PARAGLIDE_LOCALE`
   cookie without Paraglide), the zone from the `tz` cookie, against the configured allowlists. For a public route it
   reads no cookie: the locale is the URL prefix (the base locale without one) and the zone the configured default.
   With Paraglide, the middleware of a public route gets the request without `Cookie` and `Accept-Language`.
6. Renders, filling the page placeholders. A failure while resolving the presentation answers 500 with the error
   page or the JSON envelope.
7. On the response: `X-Trace-Id`; the trace id added to JSON error bodies under the API base; the security headers;
   `X-Robots-Tag` for private routes (and for the 403, 421, 503 and 500 answers the handle produces, on any path);
   `Cache-Control: private, no-store` for a private route; for a public route the `Cache-Control` it set, else
   `publicCacheControl`, except that a public error or a public response that sets a cookie is `private, no-store`;
   `Content-Language`, `x-resolved-locale` and `x-resolved-timezone`; and `Vary: Cookie, Accept-Language` on private
   routes only. A public response with a CSP nonce that a shared cache could store is sent `private, no-store`
   and logged. An answer sent `private, no-store` loses the headers a CDN or an older cache reads first: `Expires`,
   `CDN-Cache-Control` and its vendor forms, `Surrogate-Control`, `X-Accel-Expires`, `Edge-Control`,
   `X-LiteSpeed-Cache-Control`. Answers the Paraglide middleware gives itself (a locale redirect) get the same headers, without the
   presentation ones, and are `private, no-store` with `Vary: Cookie, Accept-Language` on any path.

Page placeholders for `src/app.html`:

| Placeholder | Replaced with |
| --- | --- |
| `%kit.lang%` | the resolved locale |
| `%kit.timezone%` | the resolved zone |
| `%kit.robots%` | the robots meta tag on private routes |
| `%kit.attributes%` | `pageMarkup(event, { visibility }).attributes` |
| `%kit.head%` | `pageMarkup(event, { visibility }).head` |

```html
<html lang="%kit.lang%" data-timezone="%kit.timezone%" %kit.attributes%>
  <head>
    %kit.robots% %kit.head% %sveltekit.head%
  </head>
```

Keep all five in `app.html`, where the example has them, also in an app that has no `pageMarkup` yet. The handle fills each one
once per page and only at its place: `%kit.lang%`, `%kit.timezone%` and `%kit.attributes%` in the opening tag of `<html>` (or of
`<body>`), `%kit.robots%` and `%kit.head%` in `<head>`, between its elements. `%kit.lang%` and `%kit.timezone%` may also
stand in the head before `%sveltekit.head%`, for example in a `<meta>`. Anywhere else the text stays as it is: what a person
wrote is never read as a placeholder. When a page has a value for a placeholder that `app.html` lacks, the server logs one
`[page]` warning that names it, not one for each request.

The warning also comes to an app that left placeholders out on purpose, for example because it sets `lang` itself: a private
page always has a value for `%kit.lang%`, `%kit.timezone%` and `%kit.robots%`. It comes once per server process, and on
Cloudflare Workers once per isolate, so again whenever the platform starts one. Nothing else changes: the page is sent without
the value, and `X-Robots-Tag` still goes out as a header. Name those placeholders in `omittedPlaceholders`, and the warning
stays for the others:

```ts
export const handle = createHandle({ config, omittedPlaceholders: ['lang'] });
```

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `config` | required | The `config(event)` function |
| `routes` | everything private | The policy from `@tasselli/sveltekit-seo/policy` |
| `publicCacheControl` | `private, max-age=60` | `Cache-Control` of a successful public response that sets none: a dynamic page has a CSP nonce a shared cache must not reuse. Loads and `+server` endpoints of public routes still get the full event: with a shared-cacheable value, never read cookies or the session there |
| `trace.trust` | none | `'traceparent'` or `'cf-ray'` |
| `paraglide.middleware` | none | The host's `paraglideMiddleware`; the Kit bundles no Paraglide. On a public route it gets the request without `Cookie` and `Accept-Language`, so list `url` first in the Paraglide strategy |
| `presentation.timeZoneCookie`, `presentation.localeCookie` | `tz`, `PARAGLIDE_LOCALE` | Cookie names |
| `presentation.sources(event, { uiLocale, settings })` | UI locale, then zone cookie | The source order for `presentationFor`, for example a saved preference first. Not used for public routes |
| `presentation.account` | off | The signed-in person's saved language and zone, found while the page loads, decide the same render; see [the account language](#the-account-language-in-the-same-render). Private routes only |
| `pageMarkup(event, { visibility })` | none | `{ attributes, head }` for the page, for example theme attributes; [`accessibilityMarkup`](accessibility.md#put-the-preferences-in-the-first-html) builds them from the person's accessibility preferences. On a public route `event` is a view of the URL alone: `url`, `params`, `route`, `locals.presentation`; no cookies, no request headers, no `platform`; `getClientAddress`, `fetch`, `setHeaders` and cookie writes throw |
| `errorPage(status, traceId)` | status and trace id only | The HTML for pages the handle itself fails (503 invalid configuration, 500 presentation or Paraglide failure); pass the product's catalog-translated page |
| `omittedPlaceholders` | none | The page placeholders that `app.html` leaves out on purpose, among `lang`, `timezone`, `robots`, `attributes` and `head`: the `[page]` warning does not name them; any other name throws `TypeError` |
| `hostCheck` | `'header'` | `'url'` compares the request URL instead of the Host header. Use `'url'` on Cloudflare Workers, where the URL carries the Host the edge received; keep `'header'` on Node, where the URL may come from the adapter's ORIGIN setting |
| `crossOriginWrites` | not checked | The exact paths that take a write from another origin, or the route of the own return addresses; every other path refuses one. See [writes from another origin](#writes-from-another-origin) |
| `securityHeaders` | none | Headers to add, or remove with `null`; [a file](#the-headers-of-a-file) keeps its own |

### Writes from another origin

SvelteKit refuses a form post, plain text or a request without a content type from another origin, except from the origins in
`csrf.trustedOrigins`. A provider that answers by form post, such as Apple, has to be listed there for its one callback, and
is then trusted on every route of the app. `crossOriginWrites` closes the others:

```ts
export const handle = sequence(createHandle({ config, routes, crossOriginWrites: ['/auth/oidc/callback/apple'] }), productHandle);
```

- A method other than `GET`, `HEAD` and `OPTIONS` whose `Origin` is not `PUBLIC_ORIGIN`, `null` included, answers 403
  `Bff.CsrfRejected` as JSON on every path that is not listed, whatever its content type. `[]` lists none.
- An entry is the exact path of the request, with SvelteKit's base path if there is one: no pattern, no query.
- One route is the exception: an entry that ends with the literal text `/auth/external/return/[address]`, whatever the site
  calls the parameter, with the base path in front, for example `/api/auth/external/return/[address]`. It takes every
  [own return address](ceremonies.md#a-return-address-for-each-provider), 64 lowercase hexadecimal characters in place of
  `[address]`, and nothing else. Any other entry with brackets is an exact path that holds them.
- A request without an `Origin` passes. Browsers send it on every write, so this is another server, such as a webhook sender;
  SvelteKit still refuses it for the form types. The app's own calls with `event.fetch` pass.
- It only refuses more. `csrf.trustedOrigins` still has to name the provider, the callback still checks that the origin is the
  one of its provider, and the Kit's operations still need the token and the exact public `Origin`.
- It works in `vite dev` too, where SvelteKit checks no origin. A handle that answers before this one in `sequence` is not covered.

Without the option the handle checks no write, as before.

### The account language in the same render

With `presentation: { account: true }`, a private request gets `locals.adoptPresentation`, and
`adoptAccountPresentation(event, { locale, timeZone })` (from a load, before the page renders) replaces
`locals.presentation` for this response. The session's state read calls it with the `preferredLocale` the product's
hook returns, so a page whose load reads the state renders in the account's language at once: `<html lang>`,
`%kit.timezone%`, `Content-Language`, `x-resolved-locale` and `x-resolved-timezone` follow it, with no reload. A
locale or zone outside the configured ones changes nothing, and a public route never adopts. The hook lives in the
request's own locals, so a parallel render (another person, an anonymous visitor) keeps its own language.

The Kit bundles no Paraglide: for messages to follow, point Paraglide's locale at the request's presentation, for
example `overwriteGetLocale(() => getRequestEvent().locals.presentation?.locale ?? baseLocale)` on the server, and
format dates with `locals.presentation.timeZone`. The Paraglide middleware's own locale (the cookie or the URL) still
decides the request until an adoption.

`securityHeaders` (exported) are `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin`,
`X-Frame-Options: DENY` and `Permissions-Policy: camera=(), microphone=(), geolocation=()`.

With `same-origin` a page's address goes to the product's own origin and to no other site. It is also what makes a plain
form post work without JavaScript: from a page with `no-referrer` the browser sends `Origin: null`, and SvelteKit refuses
the post (403). Do not add `'null'` to `csrf.trustedOrigins` for that: any site can send it. A page whose address holds a
secret, in the path, the query or the fragment, asks for no referrer at all with
`event.setHeaders(linkPageHeaders)` (from `@tasselli/sveltekit-bff/links`) in its load; the handle keeps a route's own
`no-referrer` whatever `securityHeaders` says, unless `null` removes the header. Such a page has no plain form post.

This holds for every page of your own with a secret in its address, not only for those a mail links to: an invitation, a link
that connects an account, an unsubscribe page. To cover them in one place, set the headers in a handle after the Kit's:

```ts
import { sequence, type Handle } from '@sveltejs/kit/hooks';
import { linkPageHeaders } from '@tasselli/sveltekit-bff/links';

const secretRoutes = new Set(['/invite/[token]', '/connect/[token]', '/unsubscribe']);

const secretPages: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  if (secretRoutes.has(event.route.id ?? '')) {
    for (const [name, value] of Object.entries(linkPageHeaders)) response.headers.set(name, value);
  }
  return response;
};

export const handle = sequence(createHandle({ config, routes }), secretPages);
```

Compression is not part of the handle: Cloudflare compresses at the edge, and a Node deployment compresses at its
proxy.

### The headers of a file

An answer of [`fileResponse`](transport.md#files) carries its own policy, a sandbox, because it holds what somebody uploaded.
The handle knows such an answer by `X-Content-Type-Options`, `Content-Security-Policy`, `Cross-Origin-Resource-Policy`,
`Cache-Control` and `Accept-Ranges`, all with the exact values of `fileResponse`. It keeps these, `Content-Type`,
`Content-Disposition` and `Content-Length`, whatever `securityHeaders` says, drops the headers that let a
shared cache store the answer, and adds its others. Any other answer is treated as always.

So a file loses its sandbox without a warning when other code touches these headers:

- **Before this handle sees the answer:** change or remove any one of the five, in a handle listed after `createHandle` in
  `sequence`, in the endpoint or with `event.setHeaders`, a `Cache-Control` for instance, and the answer is no file any more.
  The handle then writes all of `securityHeaders`, and your `Content-Security-Policy` replaces the sandbox.
- **After it:** a handle listed before `createHandle` gets the answer last, and a `Content-Security-Policy` it sets replaces
  the sandbox directly.

Let both pass by the answers of your download routes.

### Content-Security-Policy and HSTS

The handle sets neither: both depend on what the product loads and on its domains, so the product sets them.

A policy on scripts belongs to SvelteKit, which adds the nonce or the hash of its own inline script to every page:

```ts
// vite.config.ts
sveltekit({
  adapter: adapter(),
  csp: {
    mode: 'auto',
    directives: { 'script-src': ['self'], 'object-src': ['none'], 'base-uri': ['self'] },
  },
});
```

An inline script of the product in `app.html` needs `nonce="%sveltekit.nonce%"`, and a script from another host needs that
host in `script-src`. A `style-src` without `'unsafe-inline'` blocks the inline styles `pageMarkup` adds
([why](accessibility.md)). Test a stricter policy first with `reportOnly`, which takes the same directives and a
`report-uri`.

HSTS tells the browser to use HTTPS alone for the host, from its first visit on. Add it when the site and what it links to on
that host answer over HTTPS, also when the Kit's own server [serves HTTPS](runtimes.md#https-without-a-proxy). Start with a short
`max-age`, a day here, and raise it to a year (31536000) when nothing broke: a browser that has read it cannot go back to HTTP
before it ends. `includeSubDomains` covers every subdomain, those
of others too:

```ts
createHandle({ config, routes, securityHeaders: { 'Strict-Transport-Security': 'max-age=86400' } });
```

### Calls to other hosts with `event.fetch`

SvelteKit's `event.fetch` sends the visitor's cookies to the app's own host and to every host under it: an app on
`example.com` that calls `files.example.com` from a load sends it the context cookie too, which is a session. The `__Host-`
prefix of the cookie binds browsers, not a server. The Kit's own calls to the backend never go through `event.fetch`. For
a host that must not get the cookies, call the global `fetch`, or keep them at home for the whole app:

```ts
// src/hooks.server.ts
import type { HandleFetch } from '@sveltejs/kit/hooks';

// The visitor's cookies go to the app itself only.
export const handleFetch: HandleFetch = ({ event, request, fetch }) =>
  new URL(request.url).origin === event.url.origin ? fetch(request) : globalThis.fetch(request);
```

Headers the caller sets itself are sent as they are. Deleting the `cookie` header of `request` does nothing: SvelteKit adds the cookies
after `handleFetch`, in the `fetch` it hands over. An API of the product on a subdomain that reads the visitor's cookies needs an exception for
its origin.

## The error hook

`createHandleError({ extend })` gives every error the request's trace id as `traceId`; the other fields of an
error the product throws with `error()`, such as its own `id`, are kept. Unexpected errors are logged with
the method, path and trace id, and their message is replaced by the trace id, so no internal detail reaches the page.
Errors thrown with SvelteKit's `error()` and framework errors such as 404 keep their message. `extend(input, traceId)`
adds product fields to `App.Error`.
