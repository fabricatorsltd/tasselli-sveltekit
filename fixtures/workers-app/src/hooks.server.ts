import type { Handle } from '@sveltejs/kit/hooks';
import { env } from 'cloudflare:workers';
import { getRequestEvent } from '$app/server';
import { BffConfigurationError, bffConfigFromBindings } from '@fabricatorsltd/tasselli-sveltekit-bff/config';
import { traceFromRequest, visibleTraceId } from '@fabricatorsltd/tasselli-sveltekit-bff/trace';
import { chosenLocale } from '@fabricatorsltd/tasselli-sveltekit-presentation/locale';
import { presentationFor } from '@fabricatorsltd/tasselli-sveltekit-presentation/presentation';
import { usePresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';

// SvelteKit 3 on Cloudflare has no event.platform; the bindings come from cloudflare:workers.
const config = bffConfigFromBindings({ envPrefix: 'FIXTURE_', bindings: () => env });

usePresentation(() => getRequestEvent().locals.presentation);

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.trace = await traceFromRequest(event.request.headers, { trust: 'cf-ray' });
  const traceId = visibleTraceId(event.locals.trace) ?? 'unknown';
  let settings;
  try {
    settings = config(event);
  } catch (error) {
    if (!(error instanceof BffConfigurationError)) throw error;
    return Response.json({ code: error.code, traceId }, { status: error.status });
  }
  const presentation = presentationFor(settings.presentation, [
    { source: 'choice', locale: chosenLocale(event.cookies, { locales: settings.presentation.locales }) },
    { source: 'browser', timeZone: event.cookies.get('tz') },
  ]);
  event.locals.presentation = presentation;
  const response = await resolve(event, {
    transformPageChunk: ({ html }) => html.replace('%lang%', presentation.locale).replace('%timezone%', presentation.timeZone),
  });
  response.headers.set('x-resolved-locale', presentation.locale);
  response.headers.set('x-resolved-timezone', presentation.timeZone);
  response.headers.set('X-Trace-Id', traceId);
  return response;
};
