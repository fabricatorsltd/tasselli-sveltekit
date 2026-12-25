import { afterEach, assert, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, defineProductContext } from './context.ts';
import { memoryContextStore, requestEvent, type TestRequestEvent } from './testing.ts';

// How often the sealed context is serialised and its CSRF token computed. Node only: it counts calls of the globals.

let stateKey = 'q'.padEnd(43, '01234');
const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.padEnd(40, '01234'),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey,
    singleNode: 'true',
  }),
  { sealedContext: true },
);
const product = defineProductContext<{ marker: string; count: number }>({ initial: () => ({ marker: 'MARKER', count: 0 }), validate: (value) => value as { marker: string; count: number } });

afterEach(() => {
  vi.restoreAllMocks();
  stateKey = 'q'.padEnd(43, '01234');
});

async function setup() {
  const layer = createContextLayer({ config, store: memoryContextStore(), product });
  const first = requestEvent({ method: 'POST' });
  await layer.withContext(first, async (context) => void context.product.count++);
  const id = first.cookieWrites.find((write) => write.name === '__Host-app-context')!.value!;
  const request = (method = 'GET') => requestEvent({ method, cookies: { '__Host-app-context': id } });
  // The subkey of the state key is derived once per process: not part of a request.
  const warm = request();
  await layer.withContext(warm, (context) => layer.csrfToken(warm, context));
  return { layer, request };
}

const loadsOf = (event: TestRequestEvent) => [1, 2, 3, 4].map(() => ({ ...event }) as TestRequestEvent);

test('the parallel loads of one request compute one CSRF token, and another request computes its own', async () => {
  const { layer, request } = await setup();
  const sign = vi.spyOn(crypto.subtle, 'sign');
  const event = request();
  const tokens = await Promise.all(loadsOf(event).map((load) => layer.withContext(load, (context) => layer.csrfToken(load, context))));
  assert.strictEqual(new Set(tokens).size, 1);
  assert.strictEqual(sign.mock.calls.length, 1);
  const other = request();
  assert.strictEqual(await layer.withContext(other, (context) => layer.csrfToken(other, context)), tokens[0]);
  assert.strictEqual(sign.mock.calls.length, 2, 'nothing is shared between requests');
});

test('a rotation or another state key within the request gets its own token', async () => {
  const { layer, request } = await setup();
  const event = request('POST');
  const [before, rotated, rekeyed] = await layer.withContext(event, async (context) => {
    const old = await layer.csrfToken(event, context);
    layer.rotateContext(event, context);
    const moved = await layer.csrfToken(event, context);
    stateKey = 'r'.padEnd(43, '01234');
    const other = await layer.csrfToken(event, context);
    stateKey = 'q'.padEnd(43, '01234');
    return [old, moved, other];
  });
  assert.strictEqual(new Set([before, rotated, rekeyed]).size, 3);
  const next = requestEvent({ method: 'POST', cookies: { '__Host-app-context': event.cookieWrites.at(-1)!.value! } });
  assert.deepEqual(await layer.withContext(next, async (context) => [layer.matchesCsrf(context, before!), layer.matchesCsrf(context, rotated!)]), [false, true]);
});

test('a write serialises the context once, and the next read finds what was written', async () => {
  const { layer, request } = await setup();
  const stringify = vi.spyOn(JSON, 'stringify');
  const contexts = () => stringify.mock.results.filter(({ value }) => typeof value === 'string' && value.includes('MARKER')).length;
  await layer.withContext(request('POST'), async (context) => {
    assert.strictEqual(contexts(), 1, 'the snapshot of the open');
    context.product.count++;
  });
  assert.strictEqual(contexts(), 2);
  await layer.withContext(request('POST'), async (context) => {
    assert.strictEqual(context.product.count, 2);
    layer.rotateContext(request(), context);
    stringify.mockClear();
  });
  assert.strictEqual(contexts(), 1, 'a rotation stores a context that did not change');
});
