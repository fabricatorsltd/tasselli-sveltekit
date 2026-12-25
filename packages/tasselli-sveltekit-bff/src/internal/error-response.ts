import type { RequestEvent } from '@sveltejs/kit';
import { AppError } from './app-error.ts';
import { errorFieldList } from './field-errors.ts';
import { bodyError } from './json-body.ts';
import { visibleTraceId, type TraceLocals } from '../trace.ts';

/** A Guid in Tasselli's "D" spelling, the only one a user id is passed on in. */
export const canonicalGuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The answer of `errorResponse`, for a caller that logs an unexpected error itself. */
export function answerError(error: unknown, event: Pick<RequestEvent, 'locals'>): Response {
  const failure = bodyError(error);
  const known = failure instanceof AppError ? failure : new AppError('Bff.Unexpected', 500);
  const traceId = visibleTraceId((event.locals as TraceLocals).trace);
  const body: Record<string, unknown> = { code: known.code, source: known.source, status: known.status, traceId };
  if (known.retryAfterSeconds !== undefined) body.retryAfterSeconds = known.retryAfterSeconds;
  if (known.retryAt !== undefined) body.retryAt = known.retryAt;
  if (known.params) body.params = known.params;
  if (known.userId !== undefined && canonicalGuid.test(known.userId)) body.userId = known.userId;
  if (known.challenge !== undefined) body.challenge = known.challenge;
  const fields = errorFieldList(known.fields);
  if (fields) body.fields = fields;
  const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'private, no-store' });
  if (known.retryAfterSeconds !== undefined) headers.set('retry-after', String(known.retryAfterSeconds));
  return new Response(JSON.stringify(body), { status: known.status, headers });
}

const plainName = /^[A-Za-z_$][\w$.]{0,63}$/;
const location = /^\s+at (?:.*?[\s(/])?((?:[\w@.+~-]{1,120}\/){0,3}[\w@.+~-]{1,120}\.(?:[cm]?[jt]s|svelte):\d{1,7}:\d{1,7})\)?$/;

/**
 * What the log may say of an unexpected error: its class and where it was thrown, as file, line and column. Never its
 * message, which can hold what a person typed or a credential, not even when the stack repeats it over several lines.
 */
export function errorOrigin(error: unknown): string {
  try {
    const failure = error as { name?: unknown; message?: unknown; stack?: unknown; constructor?: { name?: unknown } } | null | undefined;
    const name = [error instanceof Error ? failure!.name : undefined, failure?.constructor?.name].find((candidate) => typeof candidate === 'string' && plainName.test(candidate)) ?? 'unknown';
    if (!(error instanceof Error) || typeof error.stack !== 'string') return String(name);
    // The frames follow the message as it was when the error was made; without it there, no line is trusted to be one.
    const rest = error.stack.slice(/^[\w$.]{1,64}(?: \[\w{1,64}\])?/.exec(error.stack)?.[0].length ?? error.stack.length);
    const head = [`: ${error.message}\n`, ...(error.message === '' ? ['\n'] : [])].find((text) => rest.startsWith(text));
    const frames = head === undefined ? [] : rest.slice(head.length).split('\n');
    const found = frames.filter((line) => !line.includes('node:')).map((line) => location.exec(line)?.[1]).find(Boolean);
    return found ? `${name} at ${found}` : String(name);
  } catch {
    return 'unknown';
  }
}
