import { assert, test } from 'vitest';
import { accessRefusalError, accessRefusalIn, isAccessRefusal, readAccessRefusal } from './access-refusal.ts';

const denied = 'Authentication.AccessDenied';
const unavailable = 'Authentication.AccessPolicyUnavailable';

test('only the two codes, each with its own status, are an access refusal', () => {
  assert.isTrue(isAccessRefusal(403, denied));
  assert.isTrue(isAccessRefusal(503, unavailable));
  for (const [status, code] of [[503, denied], [403, unavailable], [401, denied], [403, 'Authentication.SessionRestricted'], [403, 'Bff.Forbidden'], [403, 'constructor'], [403, undefined], [403, [denied]]] as const) {
    assert.isFalse(isAccessRefusal(status, code), `${status} ${String(code)}`);
    assert.isUndefined(accessRefusalError(status, code));
  }
  const error = accessRefusalError(403, denied)!;
  assert.deepEqual([error.code, error.status, error.source], [denied, 403, 'backend']);
});

test('the refusal is read from the flat body and from the envelope, and from nothing else', () => {
  assert.strictEqual(accessRefusalIn(403, JSON.stringify({ code: denied, traceId: 'a' })), denied);
  assert.strictEqual(accessRefusalIn(503, JSON.stringify({ isSuccess: false, error: { code: unavailable } })), unavailable);
  for (const text of ['', 'null', '[]', '"Authentication.AccessDenied"', '{', '<html>', '{"error":null}', '{"error":"x"}', '{"code":403}', '{"message":"Authentication.AccessDenied"}', JSON.stringify({ code: unavailable })]) {
    assert.isUndefined(accessRefusalIn(403, text), text);
  }
});

test('a refused fetch is read within its limits and always given up', async () => {
  const cancelled: string[] = [];
  const body = (label: string, chunks: string[], end = true) =>
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
        else if (end) controller.close();
        else return new Promise(() => undefined);
      },
      cancel: () => void cancelled.push(label),
    });
  const text = JSON.stringify({ code: denied });
  assert.strictEqual(await readAccessRefusal(new Response(body('split', [text.slice(0, 9), text.slice(9)]), { status: 403 })), denied);
  assert.isUndefined(await readAccessRefusal(new Response(null, { status: 403 })));
  assert.isUndefined(await readAccessRefusal(new Response(body('status', [text]), { status: 401 })));
  assert.isUndefined(await readAccessRefusal(new Response(body('large', [text, ' '.repeat(5_000)], false), { status: 403 })));
  assert.isUndefined(await readAccessRefusal(new Response(body('stalled', [text], false), { status: 403 })));
  assert.deepEqual(cancelled, ['status', 'large', 'stalled']);
});
