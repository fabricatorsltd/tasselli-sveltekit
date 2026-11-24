import { isHttpError, isRedirect, redirect, error } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { fromRequestInput, quietEvent, requestState } from './input.ts';
import { requestEvent } from './testing.ts';

const trace = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7' };

function capture<T>(run: () => T): { value?: T; thrown?: unknown; logs: string[] } {
  const original = console.error;
  const logs: string[] = [];
  console.error = (...args: unknown[]) => logs.push(args.join(' '));
  try {
    return { value: run(), logs };
  } catch (thrown) {
    return { thrown, logs };
  } finally {
    console.error = original;
  }
}

test('malformed input answers 404 with the injected message and logs the path, never the query', () => {
  const event = requestEvent({ url: 'https://app.example/orders/%E0%A4%A?token=secret', locals: { trace } });
  const result = capture(() => fromRequestInput(event, () => decodeURIComponent(event.url.pathname), { notFound: () => 'Not here' }));
  assert.isTrue(isHttpError(result.thrown));
  assert.strictEqual((result.thrown as { status: number }).status, 404);
  assert.strictEqual((result.thrown as { body: { message: string } }).body.message, 'Not here');
  assert.deepEqual(result.logs, [`[trace ${trace.traceId}] Request input rejected (URIError): /orders/%E0%A4%A`]);
  assert.notInclude(result.logs.join(), 'secret');
});

test('a fallback replaces the 404; SvelteKit errors and redirects pass through; good input is returned', () => {
  const event = requestEvent({ locals: { trace } });
  assert.strictEqual(capture(() => fromRequestInput(event, () => { throw new Error('bad'); }, { notFound: () => 'x', fallback: () => '/home' })).value, '/home');
  assert.isTrue(isRedirect(capture(() => fromRequestInput(event, () => redirect(303, '/login'), { notFound: () => 'x' })).thrown));
  assert.strictEqual((capture(() => fromRequestInput(event, () => error(403, 'no'), { notFound: () => 'x' })).thrown as { status: number }).status, 403);
  assert.strictEqual(fromRequestInput(event, () => 42, { notFound: () => 'x' }), 42);
});

test('requestState runs one read per request', async () => {
  let reads = 0;
  const state = requestState(async () => ++reads);
  const first = requestEvent();
  assert.strictEqual(await state(first), 1);
  assert.strictEqual(await state(first), 1, 'the same request shares the read');
  assert.strictEqual(await state(requestEvent()), 2, 'another request reads again');
});

test('quietEvent gives a plain URL copy and keeps everything else', () => {
  let untracked = 0;
  const event = { url: new URL('https://app.example/a?b=1'), untrack: <T,>(fn: () => T) => (untracked++, fn()), extra: 'kept' };
  const quiet = quietEvent(event);
  assert.strictEqual(quiet.url.href, 'https://app.example/a?b=1');
  assert.notStrictEqual(quiet.url, event.url);
  assert.strictEqual(quiet.extra, 'kept');
  assert.strictEqual(untracked, 1);
});
