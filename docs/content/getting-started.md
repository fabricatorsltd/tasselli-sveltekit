# Install the Kit and wire the hooks

## Install

The packages are published to GitHub Packages under the `@fabricatorsltd` scope. Map the scope in the product's
`.npmrc` and authenticate with a token that has `read:packages`, read from your secret store; never commit it.

```ini
@fabricatorsltd:registry=https://npm.pkg.github.com
//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
```

All Kit packages share one version. Pin it exactly:

```sh
npm install --save-exact @fabricatorsltd/tasselli-sveltekit-bff@0.1.0-pre.2 @fabricatorsltd/tasselli-sveltekit-presentation@0.1.0-pre.2
```

Requirements: Node 22.17 or later, `svelte` 5.57.3 or later, `@sveltejs/kit` 3.2.0 or later. The packages are ESM
only and import by subpath; there is no root entry point.

## Wire the server hook (Node)

```ts
// src/hooks.server.ts
import type { Handle } from '@sveltejs/kit/hooks';
import { getRequestEvent } from '$app/server';
import { BffConfigurationError } from '@fabricatorsltd/tasselli-sveltekit-bff/config';
import { bffConfigFromEnv } from '@fabricatorsltd/tasselli-sveltekit-bff/config/node';
import { traceFromRequest, visibleTraceId } from '@fabricatorsltd/tasselli-sveltekit-bff/trace';
import { chosenLocale } from '@fabricatorsltd/tasselli-sveltekit-presentation/locale';
import { presentationFor } from '@fabricatorsltd/tasselli-sveltekit-presentation/presentation';
import { usePresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';

const config = bffConfigFromEnv({ envPrefix: 'APP_', defaults: { locales: ['en', 'de'], baseLocale: 'en' } });

// Dates formatted during SSR use the presentation of the request being rendered.
usePresentation(() => getRequestEvent().locals.presentation);

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.trace = await traceFromRequest(event.request.headers);
  const traceId = visibleTraceId(event.locals.trace) ?? 'unknown';

  let settings;
  try {
    settings = config(event);
  } catch (error) {
    if (!(error instanceof BffConfigurationError)) throw error;
    console.error(`[trace ${traceId}] ${error.issues.join('; ')}`); // log only, never send issues to the browser
    return Response.json({ code: error.code, traceId }, { status: error.status });
  }

  const presentation = presentationFor(settings.presentation, [
    { source: 'choice', locale: chosenLocale(event.cookies, { locales: settings.presentation.locales }) },
    { source: 'browser', timeZone: event.cookies.get('tz') },
  ]);
  event.locals.presentation = presentation;

  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%lang%', presentation.locale),
  });
  response.headers.set('X-Trace-Id', traceId);
  return response;
};
```

Declare the locals the Kit reads and writes:

```ts
// src/app.d.ts
import type { ResolvedPresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/presentation';
import type { TraceLocals } from '@fabricatorsltd/tasselli-sveltekit-bff/trace';

declare global {
  namespace App {
    interface Locals extends TraceLocals {
      presentation?: ResolvedPresentation;
    }
  }
}

export {};
```

## Wire the server hook (Cloudflare Workers)

Only the configuration source changes. SvelteKit 3 on Cloudflare has no `event.platform`; the bindings come from
`cloudflare:workers`:

```ts
import { env } from 'cloudflare:workers';
import { bffConfigFromBindings } from '@fabricatorsltd/tasselli-sveltekit-bff/config';

const config = bffConfigFromBindings({ envPrefix: 'APP_', bindings: () => env });
```

Trust the Cloudflare ray as the trace id with `traceFromRequest(event.request.headers, { trust: 'cf-ray' })`. See
[runtimes](runtimes.md) for the compatibility flags.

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
  import { usePresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';

  let { children } = $props();
  usePresentation(() => page.data.presentation);
</script>

{@render children()}
```

## Next

- [Configuration reference](configuration.md)
- [Presentation and time](presentation.md)
- [Trace](trace.md)
