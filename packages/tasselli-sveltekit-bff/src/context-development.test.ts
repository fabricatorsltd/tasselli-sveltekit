import { assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { developmentContextStore as refused } from './context-development-refused.ts';
import { developmentContextStore } from './context-development.ts';
import { createContextLayer, namespacedStore, type ContextStore } from './context.ts';
import { AppError } from '../../tasselli-bff/src/internal/app-error.ts';
import { recordLifetimes } from '../../tasselli-bff/src/internal/record-lifetime.ts';
import { requestEvent } from './testing.ts';

const id = () => crypto.randomUUID().replaceAll('-', '').padEnd(43, 'x');
const bytes = (...values: number[]) => new Uint8Array(values);

const layerAt = (publicOrigin: string, store: ContextStore, contextStore: 'file' | 'shared' = 'shared') =>
  createContextLayer({
    config: defineBffConfig(
      () => ({ publicOrigin, backendOrigin: 'https://api.example', bffSecret: 's'.padEnd(40, '01234'), locales: ['en'], baseLocale: 'en', stateKey: 'q'.padEnd(43, '01234'), stateDirectory: '/var/lib/app', singleNode: 'true' }),
      { sealedContext: true, contextStore },
    ),
    store,
  });

async function refusal(run: () => Promise<unknown>): Promise<{ answer: [string, number]; logs: string[] }> {
  const logs: string[] = [];
  const original = console.error;
  console.error = (line: string) => void logs.push(line);
  try {
    await run();
  } catch (error) {
    assert.instanceOf(error, AppError);
    return { answer: [(error as AppError).code, (error as AppError).status], logs };
  } finally {
    console.error = original;
  }
  assert.fail('expected a refusal');
}

test('the development store follows the version rules of the port and gives out copies', async () => {
  const store = developmentContextStore();
  const [name, next] = [id(), id()];
  assert.isNull(await store.read(name));
  assert.strictEqual(await store.write(name, bytes(1), 1), false);
  assert.strictEqual(await store.write(name, bytes(1), null), 1);
  assert.strictEqual(await store.write(name, bytes(2), null), false);
  const sealed = bytes(2);
  assert.strictEqual(await store.write(name, sealed, 1), 2);
  sealed[0] = 9;
  (await store.read(name))!.sealed[0] = 9;
  assert.deepEqual(await store.read(name), { sealed: bytes(2), version: 2 });
  assert.strictEqual(await store.rotate(name, name, bytes(3), 2), false);
  assert.strictEqual(await store.rotate(name, next, bytes(3), 1), false);
  assert.strictEqual(await store.rotate(name, next, bytes(3), 2), 1);
  assert.isNull(await store.read(name));
  assert.strictEqual(await store.rotate(id(), next, bytes(4), null), false, 'the new name must not exist');
  assert.deepEqual(await store.read(next), { sealed: bytes(3), version: 1 });
  await store.remove(next);
  assert.isNull(await store.read(next));
  const short = bytes(5);
  recordLifetimes.set(short, -1);
  await store.write(name, short, null);
  assert.isNull(await store.read(name), 'a record past its time reads as absent');
  assert.strictEqual(await store.write(name, bytes(6), null), 1);
});

test('the records of the development store survive a module that is loaded again', async () => {
  const name = id();
  await developmentContextStore().write(name, bytes(7), null);
  assert.deepEqual(await developmentContextStore().read(name), { sealed: bytes(7), version: 1 });
});

test('the development store serves a local public origin only, also behind a namespace', async () => {
  const store = developmentContextStore();
  for (const candidate of [store, namespacedStore(store, 'shop'), namespacedStore(namespacedStore(store, 'shop'), 'dev')]) {
    for (const origin of ['https://localhost', 'https://localhost:5173', 'https://app.localhost:5173', 'https://127.0.0.1:5173', 'https://127.8.9.1', 'https://[::1]:5173']) {
      for (const kind of ['shared', 'file'] as const) assert.strictEqual(await layerAt(origin, candidate, kind).withContext(requestEvent(), async () => 'open'), 'open', `${origin} ${kind}`);
    }
    for (const origin of ['https://app.example', 'https://192.168.1.20:5173', 'https://0.0.0.0', 'https://localhost.example', 'https://notlocalhost', 'https://127.0.0.1.example', 'https://[::2]']) {
      const { answer, logs } = await refusal(() => layerAt(origin, candidate).withContext(requestEvent(), async () => 'open'));
      assert.deepEqual(answer, ['Bff.InvalidConfiguration', 503], origin);
      assert.match(logs.join('\n'), /Invalid configuration: developmentContextStore works only with a public origin on this machine/);
    }
  }
});

test('outside a development server the store is a function that throws', () => {
  assert.throws(() => refused(), /vite dev only/);
  assert.throws(() => namespacedStore(refused(), 'shop'), /vite dev only/);
});
