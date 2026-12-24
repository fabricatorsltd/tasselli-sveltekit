# Install the Kit and wire the hooks

## Install

The packages are published to the public npm registry under the `@tasselli` scope and install without a registry
mapping or token. The earlier names on GitHub Packages are not continued:

| Before | Now |
| --- | --- |
| `@fabricatorsltd/tasselli-sveltekit-bff` | `@tasselli/sveltekit-bff` |
| `@fabricatorsltd/tasselli-sveltekit-presentation` | `@tasselli/sveltekit-presentation` |
| `@fabricatorsltd/tasselli-sveltekit-seo` | `@tasselli/sveltekit-seo` |
| `@fabricatorsltd/tasselli-sveltekit-tools` | `@tasselli/sveltekit-tools` |
| `@fabricatorsltd/tasselli-sveltekit-ui` | `@tasselli/sveltekit-ui` |

Replace each old name in `package.json` and in every import (the subpath after the name is unchanged) and drop the
`@fabricatorsltd` registry mapping and token from `.npmrc` unless other packages need them; see the
[changelog](../../CHANGELOG.md).

All Kit packages share one version, listed in the [changelog](../../CHANGELOG.md); `<version>` stands for it. Pin it
exactly:

```sh
npm install --save-exact @tasselli/sveltekit-bff@<version> @tasselli/sveltekit-presentation@<version>
```

Requirements: Node 22.17 or later, `svelte` 5.57.3 or later, `@sveltejs/kit` 3.2.0 or later. The packages are ESM
only and import by subpath; the one root entry point is `createBff` of `@tasselli/sveltekit-bff`,
which composes the session and the ceremonies ([ceremonies](ceremonies.md)).

SvelteKit 3 removed the `$lib` alias, and `$app/paths` no longer exports `base` (use `resolve`). The examples import the
product's own modules either by a relative path or as `#lib/...` with the file's extension, through the subpath imports
of the product's `package.json`:

```json
{ "imports": { "#lib/*": "./src/lib/*" } }
```

## Wire the server hook (Node)

```ts
// src/lib/server/bff.ts
import { bffConfigFromEnv } from '@tasselli/sveltekit-bff/config/node';

export const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en', 'de'], baseLocale: 'en' } });
```

```ts
// src/hooks.server.ts
import { getRequestEvent } from '$app/server';
import { createHandle, createHandleError } from '@tasselli/sveltekit-bff/hooks';
import { usePresentation } from '@tasselli/sveltekit-presentation/time';
import { config } from './lib/server/bff';

// Dates formatted during SSR use the presentation of the request being rendered.
usePresentation(() => getRequestEvent().locals.presentation);

export const handle = createHandle({ config });
export const handleError = createHandleError();
```

The handle checks the configuration (503 when invalid) and the host (421), starts the trace, resolves the locale and
time zone, marks every route private for crawlers and sets the security headers. See [server hooks](hooks.md) for
Paraglide and the indexing policy.

Put the five page placeholders in `src/app.html`; the handle fills them ([what each one is](hooks.md#what-the-handle-does)):

```html
<html lang="%kit.lang%" data-timezone="%kit.timezone%" %kit.attributes%>
  <head>
    %kit.robots%
    %kit.head%
    %sveltekit.head%
  </head>
```

Declare the locals the Kit reads and writes:

```ts
// src/app.d.ts
import type { HandleLocals } from '@tasselli/sveltekit-bff/hooks';

declare global {
  namespace App {
    interface Error {
      traceId?: string;
    }
    interface Locals extends HandleLocals {}
  }
}

export {};
```

## Wire the server hook (Cloudflare Workers)

Only the configuration source and the host check change. SvelteKit 3 on Cloudflare has no `event.platform`; the
bindings come from `cloudflare:workers`, and the request URL carries the host the edge received:

```ts
import { env } from 'cloudflare:workers';
import { bffConfigFromBindings } from '@tasselli/sveltekit-bff/config';

export const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env });
export const handle = createHandle({ config, hostCheck: 'url', trace: { trust: 'cf-ray' } });
```

See [runtimes](runtimes.md) for the compatibility flags.

## Format dates in the browser

Send the resolved presentation to the page and register it once in the root layout, so the browser formats with the
same locale and zone the server used:

```ts
// src/routes/+layout.server.ts
export const load = ({ locals }) => ({ presentation: locals.presentation });
```

```svelte
<!-- src/routes/+layout.svelte -->
<script lang="ts">
  import { page } from '$app/state';
  import { usePresentation } from '@tasselli/sveltekit-presentation/time';

  let { children } = $props();
  usePresentation(() => page.data.presentation);
</script>

{@render children()}
```

## Next

- [Server hooks](hooks.md)
- [Call the backend](transport.md)
- [Configuration reference](configuration.md)
- [Presentation and time](presentation.md)
- [Accessibility preferences](accessibility.md)
- [Trace](trace.md)
