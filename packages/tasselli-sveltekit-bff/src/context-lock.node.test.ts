import { assert, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, defineProductContext, type KitContext } from './context.ts';
import type { AppError } from './internal/app-error.ts';
import { createSession } from './session.ts';
import { fakeSend, memoryContextStore, requestEvent } from './testing.ts';

const config = defineBffConfig(
  () => ({
    publicOrigin: 'https://app.example',
    backendOrigin: 'https://api.example',
    bffSecret: 's'.repeat(40),
    locales: ['en'],
    baseLocale: 'en',
    stateDirectory: '/var/lib/app',
    stateKey: 'q'.repeat(43),
    singleNode: 'true',
  }),
  { sealedContext: true },
);

type Theme = { theme: string | null };
const product = defineProductContext<Theme>({ initial: () => ({ theme: null }), validate: (value) => value as Theme });
const layerOf = () => createContextLayer<Theme>({ config, store: memoryContextStore(), product });

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
};

async function storedBrowser(layer: ReturnType<typeof layerOf>) {
  const first = requestEvent();
  await layer.withContext(first, async (context) => void (context.product.theme = 'light'));
  return first.cookieWrites.at(-1)!.value!;
}

// Calls of one browser, each of which holds the lock for its time on a clock the test moves.
async function inTurn(layer: ReturnType<typeof layerOf>, id: string, times: number[]) {
  const started = times.map(() => gate());
  const calls = times.map((ms, index) =>
    layer.withContext(requestEvent({ cookies: { '__Host-app-context': id }, method: 'POST' }), () => {
      started[index]!.open();
      return new Promise<string>((resolve) => setTimeout(() => resolve('done'), ms));
    }).catch((error: unknown) => (started.forEach((one) => one.open()), error)));
  for (const [index, ms] of times.entries()) {
    await started[index]!.opened;
    await vi.advanceTimersByTimeAsync(ms);
  }
  return Promise.all(calls);
}

test('a call that waits for one endless call of its browser answers 503 after three minutes, and the lock stays with its holder', async () => {
  const layer = layerOf();
  const id = await storedBrowser(layer);
  const post = (action: (context: KitContext<Theme>) => Promise<void>) => layer.withContext(requestEvent({ cookies: { '__Host-app-context': id }, method: 'POST' }), action);
  const logged: string[] = [];
  const log = vi.spyOn(console, 'error').mockImplementation((line: string) => void logged.push(line));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const [inside, stuck] = [gate(), gate()];
    const order: string[] = [];
    const holder = post(async (context) => {
      inside.open();
      await stuck.opened;
      context.product.theme = 'holder';
      order.push('holder');
    });
    await inside.opened;
    const refusals: AppError[] = [];
    const refused = () => post(async () => void order.push('never')).catch((error: AppError) => void refusals.push(error));
    const waiting = [refused(), refused()];
    await vi.advanceTimersByTimeAsync(179_000);
    assert.lengthOf(refusals, 0);
    assert.strictEqual(await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.product.theme), 'light', 'a read needs no lock');
    await vi.advanceTimersByTimeAsync(2_000);
    // A call that comes later finds the lock held for too long already.
    await Promise.all([...waiting, refused()]);
    for (const refusal of refusals) assert.deepEqual([refusal.code, refusal.status], ['Bff.ContextUnavailable', 503]);
    assert.lengthOf(refusals, 3);
    assert.match(logged[0] ?? '', /^\[trace \w+\] Context lock failed: ELOCKWAIT$/);
    stuck.open();
    await holder;
    await post(async (context) => void order.push(`next ${context.product.theme}`));
    assert.deepEqual(order, ['holder', 'next holder']);
    assert.strictEqual(vi.getTimerCount(), 0, 'no timer is left');
  } finally {
    vi.useRealTimers();
    log.mockRestore();
  }
});

test('a call waits as long as each call before it ends in time, and longer for a slow route', async () => {
  const layer = layerOf();
  const id = await storedBrowser(layer);
  const slow = layerOf();
  createSession({ layer: slow, transport: { config, routes: [{ method: 'POST', path: /^\/import$/, timeoutMs: 600_000 }], send: fakeSend([]).send } });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    assert.deepEqual(await inTurn(layer, id, [170_000, 170_000, 170_000, 1]), ['done', 'done', 'done', 'done']);
    assert.deepEqual(await inTurn(slow, id, [700_000, 1]), ['done', 'done']);
  } finally {
    vi.useRealTimers();
  }
});
