// Runs only in workerd (scripts/workers-tests.mjs): the time limit and the cancelled body of a backend call, with the
// timers and streams of that runtime.
import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { AppError } from '../../tasselli-bff/src/internal/app-error.ts';
import { requestEvent } from './testing.ts';
import { createTransport } from './transport.ts';

const config = defineBffConfig(() => ({ publicOrigin: 'https://app.example', backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en' }));

// Calls a backend that answers a body which has begun and does not end.
async function call(status: number, headers: Record<string, string>, timeoutMs: number) {
  let cancels = 0;
  let signal: AbortSignal | null | undefined;
  const body = new ReadableStream<Uint8Array>({
    start: (stream) => stream.enqueue(new TextEncoder().encode('{"a":')),
    cancel: () => void cancels++,
  });
  const transport = createTransport({
    config,
    routes: [{ method: 'GET', path: /^\/x$/ }],
    timeoutMs,
    send: () => ({
      origin: 'https://api.example',
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal;
        return new Response(body, { status, headers });
      },
    }),
  });
  const error = await transport.upstream(requestEvent({ url: 'https://app.example/api/x' }), '/x').then(
    () => undefined,
    (caught: unknown) => caught,
  );
  assert.instanceOf(error, AppError);
  return { status: (error as AppError).status, code: (error as AppError).code, cancels: () => cancels, aborted: () => signal?.aborted };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a refused redirect with an open body answers 502, cancels the body once and aborts nothing later', async () => {
  const answer = await call(302, { location: '/y' }, 100);
  assert.deepEqual([answer.status, answer.code], [502, 'Bff.InvalidBackendResponse']);
  await sleep(200);
  assert.strictEqual(answer.cancels(), 1);
  assert.strictEqual(answer.aborted(), false, 'the timer ended with the call');
});

test('a body that never ends times out with 503', async () => {
  const answer = await call(200, { 'content-type': 'application/json' }, 100);
  assert.deepEqual([answer.status, answer.code], [503, 'Bff.BackendUnavailable']);
  assert.strictEqual(answer.aborted(), true);
});
