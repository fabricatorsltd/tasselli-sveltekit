# Apply accessibility preferences before the first paint

`@tasselli/sveltekit-presentation/accessibility` models a person's accessibility preferences (text size,
spacing, fonts, contrast, motion, reading aids), stores them on the device, saves them to the person's account through a
port, and puts them on `<html>` twice: in the first HTML the server answers, and live in the browser. `/prefs` holds
small per-device UI preferences. Both subpaths are isomorphic and Workers-safe; the applier and the storage helpers run
in the browser.

The Kit names no font, color or brand. The product passes a theme (resolved CSS values) and an account port (its own API);
everything else is generic.

## The preferences

`AccessibilityOverrides` is a partial object: a key that is absent means "use the default". `accessibilityDefaults`
lists the defaults; `effectiveAccessibility(overrides)` merges them.

| Key | Values (default first) |
| --- | --- |
| `textScale` | `100`, `125`, `150`, `175`, `200` |
| `lineSpacing` | `default`, `wide`, `wider` |
| `letterSpacing`, `wordSpacing` | `default`, `wide` |
| `fontWeight` | `default`, `bold` |
| `textAlign` | `default`, `start` |
| `fontFamily` | `default`, `high-legibility`, `dyslexia-oriented` |
| `cursorSize` | `default`, `large` |
| `colorScheme` | `system`, `light`, `dark` |
| `contrast` | `system`, `standard`, `high` |
| `saturation` | `default`, `low`, `high`, `monochrome` |
| `motion` | `system`, `reduced`, `none` |
| `readingGuide` | `none`, `line`, `mask` |
| `underlineLinks`, `emphasizeFocus`, `highlightHeadings`, `highlightControls`, `hideDecorativeImages` | `false`, `true` |
| `singleKeyShortcuts` | `true`, `false` |

Validation is strict and fails closed. `accessibilityOverrides(value)` throws `AccessibilityPreferenceError` for an unknown
key, an invalid value or a value that is not a plain object; the message never echoes the value. `accessibilityRecord`
(overrides, `revision`, `updatedAt`) and `deviceAccessibilityRecord` (no revision) validate the stored shapes.
`sameAccessibility`, `canonicalAccessibility` and `updateAccessibility(current, key, value | undefined)` compare and
change overrides without mutating them. Four presets (`larger-text`, `reduced-motion`, `focus`, `easier-reading`) are
data in `accessibilityPresets`, with `applyAccessibilityPreset`, `removeAccessibilityPreset` (keeps a value another
active preset needs) and `activeAccessibilityPresets`. Their labels are product copy.

## Put the preferences in the first HTML

`accessibilityMarkup(overrides, theme, options?)` returns what the server writes so the first paint already has the
preferences: no flash of the default presentation, no reflow after hydration.

```ts
// src/hooks.server.ts
import { createHandle } from '@tasselli/sveltekit-bff/hooks';
import { accessibilityMarkup, type AccessibilityTheme } from '@tasselli/sveltekit-presentation/accessibility';

const theme: AccessibilityTheme = {
  fonts: {
    default: { stack: '"Product Sans", system-ui, sans-serif', face: 'Product Sans', preload: '/fonts/product-sans.woff2' },
    'high-legibility': { stack: '"Legible Sans", system-ui, sans-serif', face: 'Legible Sans', preload: '/fonts/legible-sans.woff2' },
  },
  colors: ({ scheme, contrast, saturation }) => productPalette(scheme, contrast, saturation), // { '--bg': '#fff', ... }
};

export const handle = createHandle({
  config,
  pageMarkup: (event) => {
    const markup = accessibilityMarkup(event.locals.accessibility, theme, { onError: console.error });
    return { attributes: markup.attributes, head: markup.head + markup.colors };
  },
});
```

`event.locals.accessibility` is the product's: the preferences it read for this request, usually the saved account
record read in the root layout's server load (the load has finished before the first HTML chunk is transformed, and
`pageMarkup` runs once per page). On a public route `pageMarkup` gets a view of the URL alone: `locals` holds only
`presentation` and `cookies` is empty, so `event.locals.accessibility` is undefined, `accessibilityMarkup` renders the
defaults and the page is the same for every visitor. The person's preferences reach a public page after hydration,
from the applier. The second argument, `{ visibility }`, says which case it is. `app.html` needs `%kit.attributes%` on `<html>` and `%kit.head%` before
`%sveltekit.head%` (see [hooks](hooks.md#what-the-handle-does)).

| Result | Content |
| --- | --- |
| `attributes` | `data-*` attributes for the product's CSS (`data-line-spacing`, `data-underline-links`, `data-font-family` and the rest, one per preference) and a `style` that sets `--text-scale` (the scale as a factor, `1.5` for `150`) and `--font-sans` (the stack of the selected family, `system-ui, sans-serif` when the theme names none) |
| `head` | A `<link rel="preload" as="font">` for the selected family's `preload` file, when the theme gives one |
| `colors` | One `<style id="kit-accessibility-colors">` with a block per color scheme and contrast the preferences leave open, each inside media queries that match only its own combination (`(prefers-color-scheme: dark)` or `(not (prefers-color-scheme: dark))`, and the same for `prefers-contrast: more`), all inside `@media not (forced-colors: active)`. Only one block applies at a time, so a property the theme sets for one combination never stays active under another, as in the applier |

What depends on a media query is left out of `attributes` until the browser knows it: `data-theme`, `data-color-scheme`,
`data-contrast` appear when the preference is explicit (`light`, `dark`, `standard`, `high`) and `data-motion` when it is
`reduced` or `none`; `data-forced-colors` is browser only. The color blocks cover the open cases, so the first paint
has the right palette for the media state the browser reports. The attributes the server renders are the ones the applier writes, with the same values, so the
product's CSS for them does not change at hydration. The ones left out are added after hydration: while a preference is
`system`, key scheme, contrast and motion styles on the media queries (or on the color custom properties the blocks
set), not on `data-theme`, `data-color-scheme`, `data-contrast` or `data-motion`, which appear only after hydration
for `system`.

The color selector defaults to `:root:root`. `%kit.head%` comes before `%sveltekit.head%`, so a product stylesheet that sets the
same properties on `:root` would otherwise win by order; the doubled selector outranks it. If your stylesheet uses a
more specific selector on the root (for example `:root[data-theme='dark']`), pass `colorSelector` with a more specific
one, or place `markup.colors` after `%sveltekit.head%` yourself.

### Content Security Policy

`pageMarkup` output is inserted by `transformPageChunk`, after SvelteKit has computed its nonces and hashes, so a
`kit.csp` nonce or hash never covers the `<style>` element or the `style` attribute. The color block and the `style`
attribute change with every request's preferences, so in practice a product that wants the first-paint styling needs
`'unsafe-inline'` for styles (`style-src`, or `style-src-elem` and `style-src-attr`). Without it the browser drops
that styling, and the page gets its presentation from the applier after hydration, which writes through the CSSOM.
Script policy is unaffected: the markup contains no script. A nonce option for the color block is possible future work.

### The theme

`AccessibilityTheme` is the product's resolved values.

- `fonts[choice]`: `{ stack, face?, preload? }`. `stack` is a CSS `font-family` value; `face` names the `@font-face` family
  the applier waits for before it switches to the choice; `preload` is an absolute path or an `https:` URL of the file.
  A choice the theme does not name uses the `default` stack.
- `colors({ scheme, contrast, saturation })`: custom properties by name with the leading `--`. Where the values come
  from (a product setting, a customer's branding) is product logic: read it inside the callback, or give the applier a
  new theme with `update(overrides, theme)`. A callback that throws leaves the product's own stylesheet in charge.

Theme output is written into a `style` attribute and a `<style>` element, so it is validated. A property name must match
`--[A-Za-z0-9_-]{1,64}` and must not be `--text-scale` or `--font-sans`, which are reserved for the Kit; a value must be
1 to 500 characters without `;`, `{`, `}`, `<`, `>`, `\`, control characters or `/*`, and with balanced `'`, `"`, `(`
and `[`, so it cannot swallow the block after it (a double quote is escaped as `&quot;` in the attribute); a font
stack such as `"Product Sans", system-ui, sans-serif` and a `colorSelector` follow the same rule; a preload must be a
plain path or an `https:` URL. In a value that uses `url()`, `src()`, `image()`, `image-set()` or `cross-fade()`, no
address (a quoted text, or what an unquoted `url()` holds) may start with `//` or with a scheme other than `data:`, and a
value that uses one of the last four takes no `var()`, so a theme value cannot make the browser call another site. Anything else is dropped (use `safeCustomProperties` to
check a table). A failure inside `accessibilityMarkup` (invalid overrides, a bad `colorSelector`) never fails the page:
the markup is empty, `onError` hears about it, and the browser applies the same presentation after hydration.

### What the server cannot know

Preferences kept only on the device (`localStorage`) never reach the server, so a person who has no account copy, or
signed out, sees the defaults until the applier runs. Only the account copy can reach the first HTML, and only when
the product reads it on the server. A draft or a device copy chosen over the account copy is applied after
hydration. `/prefs` values are browser only for the same reason.

## Keep `<html>` current in the browser

```ts
import {
  AccessibilityApplier,
  createAccessibilityStorage,
  resolveAccessibilityHydration,
} from '@tasselli/sveltekit-presentation/accessibility';

// `data` is the root layout's data: `account` is the record the server read (its overrides are what
// accessibilityMarkup rendered), `owner` is the signed-in person; both are absent when signed out.
const applier = new AccessibilityApplier(document.documentElement, window, theme);
const storage = createAccessibilityStorage(localStorage);

applier.start(data.account?.overrides ?? {}); // what the server rendered, so hydration changes nothing; follows the media queries until dispose()
const device = storage.loadDevice();
if (data.account && data.owner) {
  const shown = resolveAccessibilityHydration(data.account, device, storage.loadAccountSourceChoice(data.owner));
  applier.update(shown.overrides); // the device copy only when it differs and the person has not chosen; ask when shown.mismatch
} else if (device) {
  applier.update(device.overrides); // no account copy: the server rendered the defaults
}
applier.update(next);           // after an edit
applier.update(next, newTheme); // after the product's branding changed
```

The applier writes the same attributes and variables as the server markup (they come from one function), follows
`prefers-color-scheme`, `prefers-contrast`, `prefers-reduced-motion` and `forced-colors` live, removes the server's color
`<style>` once it owns the colors, and sets no colors under forced colors. `start` and `update` throw on invalid
overrides before changing anything. A family whose `face` is not loaded yet keeps the current family until the file
arrives (a failed load switches anyway), so text swaps once; a family the server rendered stays.

## Store the preferences on the device

`createAccessibilityStorage(storage, { keyPrefix })` (default prefix `tasselli.a11y`) keeps five values as JSON under versioned
keys: the device copy, a cache of the account copy, an unsaved draft, and two choices (keep a device copy, prefer the
account copy). Account-bound values carry an owner `{ userId, sessionId }` and are read back only for that owner.
Reads never throw: a missing, malformed or foreign value reads as absent. Writes validate (an invalid value throws) and
answer `false` when storage is missing, blocked or full. `clearAccount()` on sign-out removes everything account-bound
and keeps the device copy.

The device copy stays on a shared device after `clearAccount()`, and a preference such as the dyslexia-oriented font or
a large text scale says something about the person who set it. A product that wants sign-out to leave nothing behind
also calls `localStorage.removeItem(storage.keys.device)`.

`resolveAccessibilityHydration(account, device, accountChosen)` says what to show when the account copy loads: the
account, unless the device holds different, non-empty overrides and the person has not chosen the account; then the
device shows and `mismatch` is true so the product can ask. `draftMatchesRecord(draft, record)` tells whether a draft
is already saved.

## Save to the person's account: the port

Without a port, preferences stay on the device. With one, the product implements two functions against its own API:

```ts
import { AppRequestError } from '@tasselli/sveltekit-presentation/client';
import {
  AccountPreferencesError,
  readAccountPreferences,
  writeAccountPreferences,
  type AccountPreferences,
} from '@tasselli/sveltekit-presentation/accessibility';

const port: AccountPreferences = {
  read: () => client.get('/api/accessibility'), // { record, pending? }
  write: async ({ expectedRevision, overrides }) => {
    try {
      return await client.post('/api/accessibility', csrf, { schemaVersion: 1, overrides, expectedRevision });
    } catch (error) {
      // Map by code, not by status: a 409 can also be Bff.OutcomeUnknown, where the write may have happened.
      if (error instanceof AppRequestError && error.code === 'Preferences.Conflict') throw new AccountPreferencesError('conflict');
      if (error instanceof AppRequestError && error.status === 401) throw new AccountPreferencesError('unauthenticated');
      throw error; // anything else is "unavailable"; the retry plan then reads the record again
    }
  },
};

const screen = await readAccountPreferences(port); // 'ready' | 'unavailable' | 'unauthenticated'
const saved = await writeAccountPreferences(port, record, overrides); // 'saved' | 'conflict' | 'unauthenticated' | 'unavailable'
```

- The Kit validates every answer. A malformed record is `unavailable`. A write is `saved` only when the answer's
  revision moved past the revision the write was based on and it carries the overrides that were sent; a backend that
  ignored or altered the write is `unavailable`. Overrides equal to the record's are not sent.
- Any error that is not an `AccountPreferencesError` counts as `unavailable`. `AccountPreferencesError('unavailable',
  { retryAfterSeconds })` gives the result a `retryAt` (the hint is capped at five minutes).
- `pending` in the read answer is a write the product's server accepted and did not acknowledge, for products that
  recover an unknown outcome themselves; the Kit passes it through.
- The route, the storage, the idempotency of the write and the recovery of an unknown outcome are the product's.

`AccessibilityController` serializes the saves of one person: `bind(owner, mode)` (`device`, `account`, `session-only`,
`mismatch`), `schedule(owner, action)` (a debounce, 600 ms by default, one pending action), `execute(owner, operation)`
(one save at a time) and `invalidate()` / `dispose()`. A person change, a mode change away from `account` or a sign-out
makes every pending and running save stale, so a late answer never reaches a different person. The plans
`accessibilityEditPlan`, `accessibilityRetryPlan`, `accessibilityDraftState` and `recoveredAccessibilityState` decide, from the
current overrides and the account record, whether to schedule, retry, recover or report a conflict.

## Owner-scoped client state: `/scope`

What a tab reuses belongs to one signed-in person (by immutable user id) and one product scope (for example a tenant
and a company, outermost first). Nothing here persists; the product injects its fetches, keys and clock.

- `LifecycleLease`: `activate()` on mount, `begin()` for each piece of work, `current(generation)` before applying a
  result, `dispose()` on unmount. A newer `begin()`, an unmount or an owner change makes older work stale.
- `createScopedCache({ now?, enabled? })`: `setOwner({ userId, scope })`, `load(name, version, fetcher, ttlMs,
  scope?)`, `invalidate(scope?)`. A fresh entry answers from memory; a stale one answers at once and refreshes in the
  background, a failed refresh keeping the last good value; one read per key runs at a time. Another user (or a
  sign-out, `userId: null`) drops every entry, and a read that was in flight (a background refresh included) rejects
  with `OwnerChangedError` instead of answering the previous owner's data, and never fills the cache. `invalidate(['tenant', 'company'])` drops only that scope (a prefix by parts, so `c1` never matches `c10`)
  and keeps its reads in flight from refilling. Without an owner, and by default outside a browser (a module-level
  cache on a server would be shared by every request), nothing is kept. Use it for stable, non-sensitive reads only:
  never the authentication state, permissions or members.
- `reconcileLostSave(sent, read, same)`: after a save whose answer was lost, read the record again. `saved` when it
  holds exactly what was sent at a newer revision; `not-applied` when it is still at the base revision, so the same
  payload may go again; `conflict` otherwise, to show instead of overwriting. Never send a different payload as a
  retry.

## Per-device UI preferences: `/prefs`

```ts
import { clearUserPrefs, definePref, readPref, writePref } from '@tasselli/sveltekit-presentation/prefs';

const density = definePref<'compact' | 'roomy'>({
  name: 'table-density',
  version: 1,
  scope: 'device',
  fallback: 'roomy',
  parse: (value) => (value === 'compact' || value === 'roomy' ? value : undefined),
});

writePref(density, 'compact');
readPref(density); // 'compact'
clearUserPrefs([density, lastTab]); // on sign-out: user-scoped keys only, every version
```

Keys are `prefs:<name>:v<version>`. A `device` value is read for anyone on the device; a `user` value is stored with its
owner and read back only for that owner (`readPref(spec, owner)`). Reads and writes are best effort and never throw: a
missing, malformed or invalid stored value reads as the spec's `fallback`, and `writePref` answers `false` when nothing
was stored. A new shape of the value is a new `version`; the old key is no longer read. `definePref` checks the name
(lowercase letters, digits and hyphens) and version where the spec is declared. These values live in `localStorage`
and are visible to any script on the page: store only what the person has already been shown on this device.
Everything is browser only; a preference that must be in the first HTML belongs in the account copy, not here.
