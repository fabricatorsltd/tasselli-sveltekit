/// <reference types="node" />
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, test, vi } from 'vitest';
import { defineBffConfig } from './config.ts';
import { createContextLayer, namespacedStore } from './context.ts';
import { fileContextStore } from './context-file-store.ts';
import { seal } from '../../tasselli-bff/src/internal/crypto.ts';
import { requestEvent } from './testing.ts';

let directory: string | undefined;

/** A process id verified not to belong to any running process. */
function absentPid(): number {
  const candidates = [spawnSync(process.execPath, ['-e', '']).pid!, 99_991, 4_194_301, 2_147_483_000];
  for (const pid of candidates) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as { code?: string }).code === 'ESRCH') return pid;
    }
  }
  throw new Error('no absent process id found');
}

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    return (error as { code?: string }).code;
  }
  assert.fail('expected a refusal');
}

afterEach(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

const key = randomBytes(32).toString('base64url');
const configFor = (dir: string, more: { stateKeyPrevious?: string } = {}) =>
  defineBffConfig(
    () => ({
      publicOrigin: 'https://app.example',
      backendOrigin: 'https://api.example',
      bffSecret: 's'.padEnd(40, '01234'),
      locales: ['en'],
      baseLocale: 'en',
      stateDirectory: dir,
      ...more,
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
  // Windows has no Unix modes: Node maps them to the read-only flag and ACLs decide access, so only POSIX checks them.
  if (process.platform !== 'win32') {
    assert.strictEqual((await stat(file)).mode & 0o777, 0o600);
    assert.strictEqual((await stat(directory)).mode & 0o777, 0o700);
  }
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
  const record = { schema: 1, csrf: 'c'.repeat(43), expiresAt: Date.now() + 60_000, cookies: { '__Host-tasselli-client': { value: 'bind' } }, product: null };
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv);
  cipher.setAAD(Buffer.from(id));
  const body = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
  await writeFile(join(directory, `${createHash('sha256').update(id).digest('hex')}.sealed`), Buffer.concat([iv, cipher.getAuthTag(), body]));
  const layer = createContextLayer({ config: configFor(directory), store: fileContextStore({ directory }) });
  const seen = await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => ({ csrf: 'csrf' in context, binding: context.cookies['__Host-tasselli-client']?.value }));
  assert.deepEqual(seen, { csrf: false, binding: 'bind' }, 'the stored token of the earlier layout is dropped; the token now derives from the id');
});

test('a record is sealed under a subkey of its own; one sealed under the state key itself opens and moves to the subkey with its next write', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const id = 'e'.repeat(43);
  const file = join(directory, `${createHash('sha256').update(id).digest('hex')}.sealed`);
  const [stateKey, recordKey] = [Buffer.from(key, 'base64url'), createHmac('sha256', Buffer.from(key, 'base64url')).update('tasselli-sveltekit record v1').digest()];
  const write = async (under: Buffer, theme: string) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', under, iv);
    cipher.setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(JSON.stringify({ schema: 1, expiresAt: Date.now() + 60_000, cookies: { access: { value: theme } }, product: null })), cipher.final()]);
    await writeFile(file, Buffer.concat([iv, cipher.getAuthTag(), body]));
  };
  const opens = async (under: Buffer) => {
    const sealed = await readFile(file);
    const decipher = createDecipheriv('aes-256-gcm', under, sealed.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(sealed.subarray(12, 28));
    try {
      return JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString()).cookies.access.value as string;
    } catch {
      return undefined;
    }
  };
  const store = fileContextStore({ directory });
  const layer = createContextLayer({ config: configFor(directory), store });
  const open = (change = false) => layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => {
    if (change) context.refreshRetry = randomBytes(4).toString('hex');
    return context.cookies.access?.value;
  });
  await write(stateKey, 'earlier');
  assert.strictEqual(await open(), 'earlier');
  assert.strictEqual(await opens(stateKey), 'earlier', 'a read writes nothing');
  await open(true);
  assert.deepEqual([await opens(stateKey), await opens(recordKey)], [undefined, 'earlier']);
  assert.strictEqual(await open(), 'earlier');
  const previous = randomBytes(32);
  await write(previous, 'before the change');
  const changed = createContextLayer({ config: configFor(directory, { stateKeyPrevious: previous.toString('base64url') }), store });
  const kept = await changed.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => context.cookies.access?.value);
  assert.strictEqual(kept, 'before the change', 'the previous key opens the earlier seal too');
  await write(randomBytes(32), 'another key');
  assert.isUndefined(await open());
});

test('the sessions of the files written before the layer took the digest go on under the same names, also in a namespace, and no name opens one', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const files = fileContextStore({ directory });
  const hex = (value: string) => createHash('sha256').update(value).digest('hex');
  const record = (theme: string) => JSON.stringify({ schema: 1, expiresAt: Date.now() + 86_400_000, cookies: { access: { value: theme } }, product: null });
  for (const [store, before] of [[files, ''], [namespacedStore(files, 'shop'), 'shop:'], [namespacedStore(namespacedStore(files, 'shop'), 'test'), 'shop:test:']] as const) {
    const id = randomBytes(32).toString('base64url');
    // As the store itself names a file: by the digest of the key it is given.
    await files.write(`${before}${id}`, await seal(key, id, record(before)), null);
    const name = `${hex(`${before}${id}`)}.sealed`;
    assert.include(await readdir(directory), name);
    const layer = createContextLayer({ config: configFor(directory), store });
    const open = (cookie: string) => layer.withContext(requestEvent({ cookies: { '__Host-app-context': cookie } }), async (context) => context.cookies.access?.value);
    assert.strictEqual(await open(id), before);
    await layer.withContext(requestEvent({ cookies: { '__Host-app-context': id } }), async (context) => void (context.refreshRetry = 'r'));
    assert.strictEqual((await files.read(`${before}${id}`))?.version, 2, 'written again under the same name');
    for (const copied of [Buffer.from(hex(`${before}${id}`), 'hex').toString('base64url'), name.slice(0, 43)]) assert.isUndefined(await open(copied), 'a file name is no cookie');
  }
  assert.lengthOf((await readdir(directory)).filter((name) => name.endsWith('.sealed')), 3);
  await files.close();
});

test('a store whose lock another container took over writes and removes nothing from then on, and still reads', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const store = fileContextStore({ directory });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    assert.strictEqual(await store.write('one', new Uint8Array([1]), null), 1);
    const lock = join(directory, 'store.lock');
    const own = await readFile(lock, 'utf8');
    // An operator removed the file: nobody else holds the directory.
    await rm(lock);
    vi.advanceTimersByTime(1_000);
    assert.strictEqual(await store.write('one', new Uint8Array([2]), 1), 2);
    // Another container under the same process id takes the directory, as a restart does.
    await writeFile(lock, `${process.pid} ${crypto.randomUUID()}`);
    assert.strictEqual(await store.write('one', new Uint8Array([3]), 2), 3, 'the lock is not read for every write');
    vi.advanceTimersByTime(1_000);
    const before = await readdir(directory);
    const refused = () => Promise.all([code(store.write('one', new Uint8Array([4]), 3)), code(store.rotate('one', 'two', new Uint8Array([4]), 3)), code(store.remove('one'))]);
    assert.deepEqual(await refused(), Array(3).fill('ESTORELOCKED'));
    await writeFile(lock, own);
    vi.advanceTimersByTime(60_000);
    assert.deepEqual(await refused(), Array(3).fill('ESTORELOCKED'), 'it is not taken back: the other one wrote meanwhile');
    assert.deepEqual(await readdir(directory), before);
    assert.deepEqual((await store.read('one'))?.sealed, new Uint8Array([3]));
    // Nor does its hourly walk remove a file.
    vi.advanceTimersByTime(32 * 86_400_000);
    assert.isNull(await store.read('one'));
    await store.close();
    assert.include(await readdir(directory), before.find((name) => name.endsWith('.sealed'))!);
  } finally {
    vi.useRealTimers();
    await store.close();
  }
});

test('a restart after a crash takes over the lock of its own process id, as process 1 in a container does', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  await writeFile(join(directory, 'store.lock'), `${process.pid} instance-before-the-crash`);
  const store = fileContextStore({ directory });
  assert.isNull(await store.read('b'.repeat(43)));
  const lock = await readFile(join(directory, 'store.lock'), 'utf8');
  assert.match(lock, new RegExp(`^${process.pid} `));
  assert.notInclude(lock, 'instance-before-the-crash');
  try {
    await fileContextStore({ directory }).read('b'.repeat(43));
    assert.fail('a second store in the same process must be refused');
  } catch (error) {
    assert.strictEqual((error as { code?: string }).code, 'ESTORELOCKED');
  }
});

test('the stale lock of another process id is reported, or replaced with replaceStale', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const gone = absentPid();
  await writeFile(join(directory, 'store.lock'), `${gone} other`);
  try {
    await fileContextStore({ directory }).read('b'.repeat(43));
    assert.fail('a stale lock must be reported');
  } catch (error) {
    assert.strictEqual((error as { code?: string }).code, 'ESTORESTALE');
  }
  assert.isNull(await fileContextStore({ directory, replaceStale: true }).read('b'.repeat(43)));
  assert.match(await readFile(join(directory, 'store.lock'), 'utf8'), new RegExp(`^${process.pid} `));
  assert.deepEqual((await readdir(directory)).filter((name) => name.includes('.stale-')), [], 'nothing left aside');
});

// Unix modes only; on Windows Node maps them to the read-only flag and ACLs decide access.
test.skipIf(process.platform === 'win32')('an existing directory open to others is made private', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const inner = join(directory, 'state');
  await mkdir(inner, { mode: 0o755 });
  await chmod(inner, 0o755);
  await fileContextStore({ directory: inner }).read('b'.repeat(43));
  assert.strictEqual((await stat(inner)).mode & 0o777, 0o700);
});

test('pruning walks the whole directory, not only its first entries', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const store = fileContextStore({ directory, pruneAfterMs: 60_000 });
  const live = 'e'.repeat(43);
  await store.write(live, new Uint8Array([1]), null);
  const old = new Date(Date.now() - 3_600_000);
  for (let index = 0; index < 1_500; index++) {
    const path = join(directory, `${createHash('sha256').update(String(index)).digest('hex')}.sealed`);
    await writeFile(path, 'x');
    await utimes(path, old, old);
  }
  await store.read(live);
  for (let attempt = 0; attempt < 750 && (await readdir(directory)).length > 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual((await readdir(directory)).sort(), [`${createHash('sha256').update(live).digest('hex')}.sealed`, 'store.lock'].sort());
  // Six thousand file operations, one after the other: a loaded machine takes longer than the default 5 seconds.
}, 30_000);

test('a record past its time reads as absent before the walk comes to it, and the walk never removes one written meanwhile', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const ids = Array.from({ length: 400 }, (_, index) => String(index).padStart(43, 'r'));
  // A few rounds: a write and the removal of the file it replaces meet only now and then.
  for (let round = 0; round < 5; round++) {
    const old = new Date(Date.now() - 3_600_000);
    for (const id of ids) {
      const path = join(directory, `${createHash('sha256').update(id).digest('hex')}.sealed`);
      await writeFile(path, 'old');
      await utimes(path, old, old);
    }
    const store = fileContextStore({ directory, pruneAfterMs: 60_000 });
    // The first read starts the walk, beside the writes.
    assert.isNull(await store.read(ids[0]!));
    const versions = await Promise.all(ids.map((id) => store.write(id, new Uint8Array([2]), null)));
    assert.deepEqual([...new Set(versions)], [1], 'each is a new record');
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (const id of ids) assert.deepEqual(await store.read(id), { sealed: new Uint8Array([2]), version: 1 });
    await store.close();
  }
}, 30_000);

test('close releases the directory and the lock, so a new store can open it; the closed store refuses calls', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const first = fileContextStore({ directory });
  await first.write('b'.repeat(43), new Uint8Array([1]), null);
  await first.close();
  assert.notInclude(await readdir(directory), 'store.lock');
  try {
    await first.read('b'.repeat(43));
    assert.fail('a closed store must refuse calls');
  } catch (error) {
    assert.match(String(error), /closed/);
  }
  const second = fileContextStore({ directory });
  assert.deepEqual(await second.read('b'.repeat(43)), { sealed: new Uint8Array([1]), version: 0 });
  await second.close();
});

test('a symlink to a held directory is the same directory', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const target = join(directory, 'state');
  const alias = join(directory, 'alias');
  const store = fileContextStore({ directory: target });
  await store.read('b'.repeat(43));
  await symlink(target, alias);
  assert.strictEqual(await code(fileContextStore({ directory: alias }).read('b'.repeat(43))), 'ESTORELOCKED');
  await store.close();
  const again = fileContextStore({ directory: alias });
  assert.isNull(await again.read('b'.repeat(43)));
  await again.close();
});

test('an unreadable lock is stale only when it is old and replaceStale is set', async () => {
  directory = await mkdtemp(join(tmpdir(), 'kit-store-'));
  const lock = join(directory, 'store.lock');
  await writeFile(lock, '');
  assert.strictEqual(await code(fileContextStore({ directory, replaceStale: true }).read('b'.repeat(43))), 'ESTORESTALE', 'a young empty lock may be a starting process');
  const old = new Date(Date.now() - 60_000);
  await utimes(lock, old, old);
  assert.strictEqual(await code(fileContextStore({ directory }).read('b'.repeat(43))), 'ESTORESTALE', 'without replaceStale it is reported');
  const store = fileContextStore({ directory, replaceStale: true });
  assert.isNull(await store.read('b'.repeat(43)));
  assert.match(await readFile(lock, 'utf8'), new RegExp(`^${process.pid} `));
  await store.close();
});
