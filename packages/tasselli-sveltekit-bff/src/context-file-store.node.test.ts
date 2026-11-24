/// <reference types="node" />
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, test } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer } from './context.ts';
import { fileContextStore } from './context-file-store.ts';
import { requestEvent } from './testing.ts';

let directory: string | undefined;

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

const key = randomBytes(32).toString('base64url');
const configFor = (dir: string) =>
  defineBffConfig(
    () => ({
      publicOrigin: 'https://app.example',
      backendOrigin: 'https://api.example',
      bffSecret: 's'.repeat(40),
      locales: ['en'],
      baseLocale: 'en',
      stateDirectory: dir,
      stateKey: key,
      singleNode: 'true',
    }),
    { sealedContext: true },
  );

test('versions, rotation and removal follow the port rules; files are private', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const store = fileContextStore({ directory });
  const id = 'b'.repeat(43);
  assert.isNull(await store.read(id));
  assert.strictEqual(await store.write(id, new Uint8Array([1, 2]), 0), false, 'a new record must name null');
  assert.strictEqual(await store.write(id, new Uint8Array([1, 2]), null), 1);
  assert.strictEqual(await store.write(id, new Uint8Array([3]), null), false);
  assert.strictEqual(await store.write(id, new Uint8Array([3]), 1), 2);
  assert.deepEqual(await store.read(id), { sealed: new Uint8Array([3]), version: 2 });
  const file = join(directory, `${createHash('sha256').update(id).digest('hex')}.sealed`);
  assert.strictEqual((await stat(file)).mode & 0o777, 0o600);
  assert.strictEqual((await stat(directory)).mode & 0o777, 0o700);
  const next = 'c'.repeat(43);
  assert.strictEqual(await store.rotate(id, next, new Uint8Array([4]), 1), false, 'a stale version cannot rotate');
  assert.strictEqual(await store.rotate(id, next, new Uint8Array([4]), 2), 1);
  assert.isNull(await store.read(id));
  await store.remove(next);
  assert.isNull(await store.read(next));
  assert.deepEqual((await readdir(directory)).sort(), ['store.lock']);
});

test('a second process on the same directory is refused; a stale lock is reported', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  await writeFile(join(directory, 'store.lock'), '1');
  try {
    await fileContextStore({ directory }).read('b'.repeat(43));
    assert.fail('the lock of pid 1 must be respected');
  } catch (error) {
    assert.include(['ESTORELOCKED', 'ESTORESTALE'], (error as { code?: string }).code);
  }
  await writeFile(join(directory, 'store.lock'), 'garbage');
  try {
    await fileContextStore({ directory }).read('b'.repeat(43));
    assert.fail('an invalid lock must be reported');
  } catch (error) {
    assert.strictEqual((error as { code?: string }).code, 'ESTORESTALE');
  }
});

test('the context layer reads files sealed in the earlier file layout (iv, tag, ciphertext; id as AAD)', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const id = 'd'.repeat(43);
  const record = { schema: 1, csrf: 'c'.repeat(43), expiresAt: Date.now() + 60_000, cookies: { '__Host-foundation-client': { value: 'bind' } }, product: null };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv);
  cipher.setAAD(Buffer.from(id));
  const body = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
  await writeFile(join(directory, `${createHash('sha256').update(id).digest('hex')}.sealed`), Buffer.concat([iv, cipher.getAuthTag(), body]));
  const layer = createContextLayer({ config: configFor(directory), store: fileContextStore({ directory }) });
  const seen = await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => ({ csrf: context.csrf, binding: context.cookies['__Host-foundation-client']?.value }));
  assert.deepEqual(seen, { csrf: 'c'.repeat(43), binding: 'bind' });
});
