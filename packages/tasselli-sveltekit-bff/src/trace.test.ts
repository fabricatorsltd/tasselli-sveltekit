import type { RequestEvent } from '@sveltejs/kit';
import { assert, test } from 'vitest';
import { childTraceparent, isTraceId, quietly, traceFromRequest, visibleTraceId, type Trace } from './trace.ts';
import { requestEvent } from './testing.ts';

const spoofed = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

test('every request gets a fresh W3C trace; a browser traceparent is ignored by default', async () => {
  const trace = await traceFromRequest(new Headers({ traceparent: spoofed }));
  assert.match(trace.traceId, /^[0-9a-f]{32}$/);
  assert.match(trace.spanId, /^[0-9a-f]{16}$/);
  assert.notStrictEqual(trace.traceId, '4bf92f3577b34da6a3ce929d0e0e4736', 'a spoofed header is never trusted by default');
  assert.notStrictEqual((await traceFromRequest(new Headers())).traceId, trace.traceId, 'each request has its own id');
});

test('a trusted proxy header continues the trace only when it is valid', async () => {
  const trusted = await traceFromRequest(new Headers({ traceparent: spoofed }), { trust: 'traceparent' });
  assert.strictEqual(trusted.traceId, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.notStrictEqual(trusted.spanId, '00f067aa0ba902b7', 'the BFF opens its own span');
  for (const bad of [
    '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
    '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra',
    'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    'garbage',
  ]) {
    const own = bad.split('-')[1]?.toLowerCase();
    const { traceId } = await traceFromRequest(new Headers({ traceparent: bad }), { trust: 'traceparent' });
    assert.notStrictEqual(traceId, own, bad);
    assert.isTrue(isTraceId(traceId), bad);
  }
});

test('a later traceparent version is read through its version 00 prefix', async () => {
  for (const header of ['01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01', '02-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-future']) {
    assert.strictEqual((await traceFromRequest(new Headers({ traceparent: header }), { trust: 'traceparent' })).traceId, '4bf92f3577b34da6a3ce929d0e0e4736', header);
  }
});

test('a Cloudflare ray maps to a stable trace id', async () => {
  const headers = new Headers({ 'cf-ray': '8e4c2a7b9f1d3e5a-MXP' });
  const ray = await traceFromRequest(headers, { trust: 'cf-ray' });
  assert.strictEqual(ray.traceId, (await traceFromRequest(headers, { trust: 'cf-ray' })).traceId);
  assert.strictEqual(ray.traceId, '7f4d481d0449352d75dab8efbda06c2e', 'the first 16 bytes of its SHA-256');
  assert.notStrictEqual((await traceFromRequest(new Headers({ 'cf-ray': 'bad ray!' }), { trust: 'cf-ray' })).traceId, ray.traceId);
  assert.notStrictEqual((await traceFromRequest(headers)).traceId, ray.traceId, 'ignored unless trusted');
});

test('a backend call gets a child span in the same trace', async () => {
  const trace = await traceFromRequest(new Headers());
  const child = childTraceparent(trace);
  assert.match(child, new RegExp(`^00-${trace.traceId}-[0-9a-f]{16}-01$`));
  assert.notStrictEqual(child.split('-')[2], trace.spanId);
  assert.notStrictEqual(childTraceparent(trace), child, 'one span per call');
});

test('the visible id is the backend one once known', async () => {
  const trace: Trace = await traceFromRequest(new Headers());
  assert.strictEqual(visibleTraceId(trace), trace.traceId);
  trace.backendTraceId = '0af7651916cd43dd8448eb211c80319c';
  assert.strictEqual(visibleTraceId(trace), '0af7651916cd43dd8448eb211c80319c');
  assert.strictEqual(visibleTraceId(undefined), undefined);
  for (const value of ['0af7651916cd43dd8448eb211c80319c', 'f'.repeat(32)]) assert.isTrue(isTraceId(value));
  for (const value of ['0'.repeat(32), '<b>x</b>', 'A'.repeat(32), 42, undefined]) assert.isFalse(isTraceId(value));
});

test('an optional read that fails is swallowed and never changes the visible id', async () => {
  const trace = await traceFromRequest(new Headers());
  const event = requestEvent({ locals: { trace } });
  const failing = async (inner: RequestEvent) => {
    const locals = inner.locals as { trace: Trace; presentation?: string };
    locals.trace.backendTraceId = '0af7651916cd43dd8448eb211c80319c';
    locals.presentation = 'kept';
    throw new Error('optional read failed');
  };
  assert.strictEqual(await quietly(event, failing), undefined);
  assert.strictEqual(visibleTraceId((event.locals as { trace: Trace }).trace), trace.traceId);
  assert.strictEqual((event.locals as { presentation?: string }).presentation, 'kept', 'other locals still reach the request');
  assert.strictEqual(await quietly(event, async (inner) => (inner.locals as { trace: Trace }).trace.traceId), trace.traceId);
  assert.strictEqual(await quietly(event, () => { throw new Error('sync'); }), undefined, 'a synchronous throw too');
  await quietly(event, async (inner) => {
    const locals = inner.locals as { trace?: Trace };
    delete locals.trace;
    Object.defineProperty(locals, 'trace', { value: { traceId: 'f'.repeat(32), spanId: 'f'.repeat(16) } });
  });
  assert.strictEqual((event.locals as { trace: Trace }).trace, trace, 'delete and defineProperty cannot replace it either');
});
