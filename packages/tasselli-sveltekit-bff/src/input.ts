import { error, isHttpError, isRedirect, type RequestEvent } from '@sveltejs/kit';
import { visibleTraceId, type TraceLocals } from './trace.ts';

// Malformed request input (a bad escape, an invalid id in the path or query) answers 404, never 500.

export interface RequestInputOptions<T> {
  /** The not-found message shown to the person: a catalog message, for example `m['app.page_not_found']`. */
  notFound: () => string;
  /** A value to use instead of answering 404, for example a redirect target. */
  fallback?: () => T;
}

/**
 * Runs `read`, which interprets the path, query or form of a page request. A failure is logged with the trace id and
 * the path (never the query, cookies or body) and answered with `fallback`, else 404 with the injected message.
 * SvelteKit `error()` and `redirect()` pass through. Backend reads must not go through this: their failures keep
 * their own answers.
 */
export function fromRequestInput<T>(event: { locals: unknown; url: URL }, read: () => T, options: RequestInputOptions<T>): T {
  try {
    return read();
  } catch (failure) {
    if (isHttpError(failure) || isRedirect(failure)) throw failure;
    // The error name or code only: a message can echo the input.
    const code = (failure as { code?: unknown } | null)?.code;
    const name = typeof code === 'string' ? code : failure instanceof Error ? failure.name : typeof failure;
    const traceId = visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown';
    console.error(`[trace ${traceId}] Request input rejected (${name}): ${event.url.pathname}`);
    if (options.fallback) return options.fallback();
    error(404, options.notFound());
  }
}

/**
 * Shares one read between every load of the same HTTP request, for example the session state read by a layout and
 * a page. The read runs at most once per request.
 */
export function requestState<T>(read: (event: RequestEvent) => Promise<T>): (event: RequestEvent) => Promise<T> {
  const reads = new WeakMap<Request, Promise<T>>();
  return (event) => {
    let pending = reads.get(event.request);
    if (!pending) {
      pending = read(event);
      reads.set(event.request, pending);
    }
    return pending;
  };
}

/** A copy of a load event whose `url` does not register a dependency, for layout reads that inspect the path. */
export function quietEvent<E extends { url: URL; untrack: <T>(fn: () => T) => T }>(event: E): E {
  return Object.assign(Object.create(event) as E, { url: new URL(event.untrack(() => event.url.href)) });
}
