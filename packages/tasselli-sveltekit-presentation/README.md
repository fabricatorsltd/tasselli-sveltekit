# @tasselli/sveltekit-presentation

Isomorphic time and locale helpers, request presentation resolution, accessibility preferences, per-device preference
helpers and browser helpers for calls to the BFF. Every subpath is Workers-safe.

Requirements: Node 22.17 or later, `svelte` 5.57.3 or later, `@sveltejs/kit` 3.2.0 or later. ESM only; import by
subpath. The code is in `@tasselli/presentation`, a dependency without SvelteKit; this package exports its names. How the backend applies `x-locale` and `x-timezone` is described in the Tasselli guide
[presentation and localization](https://docs.fabricators.dev/tasselli/0.29.1/guides/presentation-localization/).

## `/presentation`

Resolves the locale and time zone of one request against the host's allowlists. Sources are read in the order the
host lists them; the first allowed value wins, separately for locale and zone. The result is always an allowed
value, so it can be forwarded to Tasselli as `x-locale` and `x-timezone`.

```ts
import { presentationFor } from '@tasselli/sveltekit-presentation/presentation';

const settings = { locales: ['en', 'de'], baseLocale: 'en', defaultTimeZone: 'UTC' }; // reuse one object

const presentation = presentationFor(settings, [
  { source: 'account', locale: saved?.locale, timeZone: saved?.timeZone },
  { source: 'browser', locale: paraglideLocale, timeZone: event.cookies.get('tz') },
]);
// { locale, timeZone, origin: { locale: 'account' | 'browser' | 'fallback', timeZone: ... } }
```

Settings are validated once per object. Invalid settings throw `InvalidPresentationSettings`, whose `issues` name
fields and never echo values. `locales` has no default; `defaultTimeZone` defaults to `UTC` and must be in
`timeZones` when that list is set; without `timeZones` every IANA zone known to the runtime is allowed, in its
canonical spelling only (offsets such as `+01` and case variants such as `europe/rome` are refused).

## `/time`

The one place that parses wire instants and formats dates and times. Wire instants need `Z` or a `+hh:mm` offset;
impossible calendar fields are rejected instead of rolled over. Formatting takes the presentation explicitly or
reads it from the source registered with `usePresentation`, which on the server reads the current request:

```ts
import { getRequestEvent } from '$app/server';
import { usePresentation } from '@tasselli/sveltekit-presentation/time';

usePresentation(() => getRequestEvent().locals.presentation);
```

Without a source the Tasselli defaults apply (`en-US`, `UTC`); `usePresentation(read, { fallback })` changes them.

## `/locale`

The person's saved language drives the UI language cookie (Paraglide's `PARAGLIDE_LOCALE` by default).

- `chosenLocale(cookies, { locales, preferred })`: the language to forward as `x-locale`, or undefined when there is
  no choice (the backend then applies its own default).
- `syncLocaleCookie(cookies, preferred, { locales, apply })`: aligns the UI cookie with the saved preference; a
  source cookie (`app-locale-source` by default) marks cookies the server wrote.
- `localeToApply(preferred, rendered, locales, tried)` and `localeSwitchKey(sessionId, locale)`: switch an already
  rendered page once, without a reload loop.

Cookie names, lifetime and the Secure attribute are options (`localeCookie`, `localeSourceCookie`, `maxAge`,
`secure`).

## `/accessibility`

The accessibility preferences of a person: a strict schema (text size, spacing, fonts, contrast, motion, reading aids),
a device store, an account store port the product implements (`AccountPreferences`: `read`, `write`), an applier that
keeps `<html>` current in the browser, and `accessibilityMarkup` for the server, so the first HTML already carries
the preferences. The Kit names no font, color or brand: the product passes a theme of resolved CSS values.

```ts
import { accessibilityMarkup } from '@tasselli/sveltekit-presentation/accessibility';

// In the server handle's pageMarkup: attributes for <html> and the head markup of this request's preferences.
const { attributes, head, colors } = accessibilityMarkup(overrides, theme);
```

## `/prefs`

Versioned per-device UI preferences in `localStorage` (`definePref`, `readPref`, `writePref`, `clearUserPrefs`), with
owner-scoped values for the signed-in person. Best effort, browser only.

## `/client`

Browser helpers for calls to the BFF: `createClient()` gives `readState`, `get` and `post` (with `X-App-CSRF` and a
request id reused across retries of the same write), and failures throw `AppRequestError` with the trace id.
`keepalive(path, body)` sends a write at once with `fetch`'s `keepalive` flag and the CSRF token the client holds, for a
page that is going away.

## `/scope`

Owner-scoped client state: `LifecycleLease` (stale work after a newer start or an unmount), `createScopedCache` (an
in-memory stale-while-revalidate cache for one signed-in owner and scope, cleared on an owner change, a read that outlived its owner rejecting with `OwnerChangedError`, invalidated per
scope prefix) and `reconcileLostSave` (settles a save whose answer was lost from a fresh revisioned read).

## `/presence-client`

`trackPresence(client, { type, id, editing, onChange, stream })` keeps this page present on a record behind the BFF's
presence routes (Tasselli 0.35) and returns the function that stops it: it beats while the page is visible (and while
hidden only when `editing()` is true), when `editing()` changes and when the page is shown again, leaves with
`client.keepalive` on `pagehide`, reads after each event of the BFF's stream, stops on 400, 401, 403 and 404 and backs off
with jitter on 409, 429, 503 and a network failure. It mints its client id in memory, renders nothing and hands the
viewers to `onChange`. `client.keepalive(path, body)` from `/client` is the write it leaves with. See
[presence](../../docs/content/presence.md).

## `/search-client`

`createSearchClient(client, { minimumLength, debounceMs })` asks the BFF's search routes (Tasselli 0.37) for results:
`search(text)` waits 120 ms after the last keystroke, aborts the request in flight when a newer text comes, skips a text
below `minimumLength` and answers the checked results (links that are not relative paths are dropped). It also reads the
person's `frequent` and `recent` items and forgets items or everything, and stops on a 404 from a host without the routes.
`createUsageRecorder(client)` batches `record(kind, id)` into the usage memory: at most 64 events queued, a batch at 16
events, every 10 seconds and when the page is hidden, one retry of a failed batch after 2 to 10 seconds, and a `keepalive`
send of at most 32 events and 8 KiB on `pagehide`. It reads the person's setting once and records nothing for a person who
opted out. See [search and usage memory](../../docs/content/search.md).

## `/realtime-client`

`realtimeConnectionOptions(hub, { prepare, onSignedOut, onReconnected })` returns the `withUrl` options of
`@microsoft/signalr` (a dependency of the product) for a hub served through the BFF's `/realtime`: WebSockets, no
negotiate, an empty token, and `attach(connection)`. It sends the prepare request before every connect, one tab at a
time, stops on a sign-out or a revocation close and restarts on a growing, jittered wait. `client.prepareRealtime(body)`
from `/client` is the `prepare` to pass:

```ts
const options = realtimeConnectionOptions('notices', { prepare: (body) => client.prepareRealtime(body) });
const connection = new HubConnectionBuilder().withUrl(options.url, options).build();
options.attach(connection);
await connection.start();
```
