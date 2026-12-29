import type { BffEvent } from '../core/event.ts';
import { AppError } from './app-error.ts';
import type { Send } from './send.ts';
import type { BffConfig, BffSettings } from './settings.ts';
import { visibleTraceId, type TraceLocals } from '../core/trace.ts';

// Where a backend request goes, shared by the transport and the realtime gate: the path check and the default send
// port. Kept off the public subpaths.

// One repetition, never one inside another: a refused path costs one pass over it. The same holds for every path pattern
// of the Kit; empty segments are a check of their own.
const pathPattern = /^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/;

/**
 * Whether a path is safe to append to the backend origin: absolute, no empty or dot segments, no query, and no
 * encoded slash, backslash, NUL or percent, which a decoding proxy in front of the backend could turn into traversal.
 */
export function safePath(path: string): boolean {
  if (!pathPattern.test(path) || path.includes('//') || /%(?:2f|5c|00|25)/i.test(path)) return false;
  return !path.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment));
}

/**
 * The URL origin of requests through a binding configured without `backendOrigin`. A service binding routes by the
 * binding, not by the URL; `.invalid` (RFC 6761) never resolves, so the origin cannot reach anything else.
 */
export const bindingOrigin = 'https://backend.invalid';

/** The public address on a private hop (`forwardPublicOrigin`), from the configuration alone; empty when it is off. */
export const forwardedHeaders = (settings: Pick<BffSettings, 'publicOrigin' | 'forwardPublicOrigin'>): Record<string, string> =>
  settings.forwardPublicOrigin ? { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': new URL(settings.publicOrigin).host } : {};

export function defaultSend<E extends BffEvent = BffEvent>(config: BffConfig<E>, bindings: ((event: E) => unknown) | undefined): Send<E> {
  return (event) => {
    const backend = config(event).backend;
    if (backend.kind === 'origin') return { origin: backend.origin, fetch: (input, init) => globalThis.fetch(input, init) }; // kit-allow-global-fetch: the default send port
    // A named binding that is missing never falls back to the network.
    const env = bindings?.(event);
    const binding = env && typeof env === 'object' ? (env as Record<string, unknown>)[backend.binding] : undefined;
    const send = binding && (typeof binding === 'object' || typeof binding === 'function') ? (binding as { fetch?: unknown }).fetch : undefined;
    if (typeof send !== 'function') {
      console.error(`[trace ${visibleTraceId((event.locals as TraceLocals | undefined)?.trace) ?? 'unknown'}] Invalid configuration: the backend binding ${backend.binding} is missing or cannot send`);
      throw new AppError('Bff.InvalidConfiguration', 503);
    }
    return { origin: backend.origin ?? bindingOrigin, fetch: (input, init) => send.call(binding, input, init) as Promise<Response> };
  };
}

