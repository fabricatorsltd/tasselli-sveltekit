import type { RequestEvent } from '@sveltejs/kit';

// W3C trace context per request, like a Cloudflare Ray ID: the BFF starts a trace, forwards it to the backend with a
// new span on every call, and shows the trace id as the reference of any error. Foundation answers with its own id in
// X-Fabricators-TraceId and in the error body; that id wins once known, so it matches the backend logs.

export interface Trace {
  traceId: string;
  spanId: string;
  /** Set when a backend answer carried a valid trace id. */
  backendTraceId?: string;
}

/** Locals the trace helpers read. Hosts add this to `App.Locals`. */
export interface TraceLocals {
  trace?: Trace;
}

/**
 * Which incoming header may continue a trace. Off by default: a browser-sent `traceparent` is never trusted. Set it
 * only behind a proxy that overwrites the header (`traceparent`) or that sets `cf-ray` (Cloudflare).
 */
export type TraceTrust = 'traceparent' | 'cf-ray';

const traceIdPattern = /^[0-9a-f]{32}$/;
// Version 00 has exactly four fields. Later versions (01 to fe) must start with the same fields and may append more.
const traceparentPattern = /^(?:00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}|(?!00|ff)[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}(?:-.*)?)$/;
const rayPattern = /^[0-9a-zA-Z-]{8,64}$/;

function hex(bytes: number): string {
  let value = '';
  while (!/[1-9a-f]/.test(value)) {
    value = Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return value;
}

/** A 32-hex, non-zero W3C trace id. */
export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && traceIdPattern.test(value) && !/^0+$/.test(value);
}

function parentTraceId(header: string | null): string | undefined {
  const match = traceparentPattern.exec(header?.trim() ?? '');
  if (!match) return undefined;
  const traceId = match[1] ?? match[3];
  const spanId = match[2] ?? match[4]!;
  return isTraceId(traceId) && !/^0+$/.test(spanId) ? traceId : undefined;
}

async function rayTraceId(ray: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ray)));
  return Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A new trace for an incoming request. Only the trusted header, when configured and valid, continues a trace. */
export async function traceFromRequest(headers: Headers, options: { trust?: TraceTrust | undefined } = {}): Promise<Trace> {
  let traceId: string | undefined;
  if (options.trust === 'traceparent') traceId = parentTraceId(headers.get('traceparent'));
  else if (options.trust === 'cf-ray') {
    const ray = headers.get('cf-ray');
    if (ray && rayPattern.test(ray)) traceId = await rayTraceId(ray);
  }
  return { traceId: isTraceId(traceId) ? traceId : hex(16), spanId: hex(8) };
}

/** A `traceparent` for one backend call: the same trace, a new span, sampled. */
export function childTraceparent(trace: Trace): string {
  return `00-${trace.traceId}-${hex(8)}-01`;
}

/** The id shown to people: the backend's when an answer carried one, otherwise the BFF's. */
export function visibleTraceId(trace: Trace | undefined): string | undefined {
  return trace?.backendTraceId ?? trace?.traceId;
}

/**
 * Runs an optional read whose failure is swallowed, so it cannot change the visible id: the read sees its own copy
 * of the trace (same trace and span), and every other local still reaches the request's locals. The copy reaches
 * the read through its `event` argument only; code that calls `getRequestEvent()` sees the request's own trace.
 */
export function quietly<T>(event: RequestEvent, read: (event: RequestEvent) => Promise<T>): Promise<T | undefined> {
  const locals = event.locals as TraceLocals & Record<PropertyKey, unknown>;
  const own = locals.trace ? { ...locals.trace } : undefined;
  const view = new Proxy(locals, {
    get: (target, key) => (key === 'trace' ? own : Reflect.get(target, key)),
    set: (target, key, value) => (key === 'trace' ? true : Reflect.set(target, key, value)),
    deleteProperty: (target, key) => (key === 'trace' ? true : Reflect.deleteProperty(target, key)),
    defineProperty: (target, key, descriptor) => (key === 'trace' ? true : Reflect.defineProperty(target, key, descriptor)),
  });
  let run: Promise<T>;
  try {
    run = read(Object.create(event, { locals: { value: view } }) as RequestEvent);
  } catch {
    return Promise.resolve(undefined);
  }
  return run.catch(() => undefined);
}
