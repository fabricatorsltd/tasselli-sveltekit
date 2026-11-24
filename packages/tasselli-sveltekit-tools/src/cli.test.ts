/// <reference types="node" />
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, assert, test } from 'vitest';
import { run } from './cli.ts';

let root: string | undefined;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function workspace(files: Record<string, string>) {
  root = await mkdtemp(join(tmpdir(), 'kit-cli-'));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const out: string[] = [];
  const err: string[] = [];
  const io = { cwd: root, out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
  return { io, out, err };
}

test('text reports findings and exits 1; a clean tree exits 0', async () => {
  const { io, out } = await workspace({ 'src/routes/+page.svelte': "<h1>Welcome</h1>\n<p>{m['app.ok']()}</p>\n" });
  assert.strictEqual(await run(['text'], io), 1);
  assert.deepEqual(out, [`${join('src', 'routes', '+page.svelte')}:1:5 text: Welcome`, '1 user-visible text(s) outside the catalogs.']);
  out.length = 0;
  assert.strictEqual(await run(['text', 'src/routes'], { ...io, cwd: io.cwd }), 1);
  await writeFile(join(root!, 'src/routes/+page.svelte'), "<h1>{m['app.title']()}</h1>\n");
  assert.strictEqual(await run(['text'], io), 0);
});

test('the options module configures both commands', async () => {
  const { io, out } = await workspace({
    'src/routes/+page.svelte': '<h1>Fabricators</h1>\n',
    'messages/en.json': JSON.stringify({ 'app.title': 'Orders' }),
    'messages/de.json': JSON.stringify({}),
    'tasselli-sveltekit-tools.config.js': "export default { text: { allow: ['Fabricators'] }, catalogs: { directories: ['messages'], namespace: 'app' } };\n",
  });
  assert.strictEqual(await run(['text'], io), 0);
  assert.strictEqual(await run(['catalogs'], io), 1);
  assert.include(out.join('\n'), `messages/de.json app.title: CatalogMissingKey`);
});

test('--config=file is accepted', async () => {
  const { io } = await workspace({ 'src/a.svelte': '<p>Acme</p>\n', 'tools.mjs': "export default { text: { allow: ['Acme'] } };\n" });
  assert.strictEqual(await run(['text', '--config=tools.mjs'], io), 0);
  assert.strictEqual(await run(['text'], io), 1);
});

test('usage errors exit 2', async () => {
  const { io, err, out } = await workspace({});
  assert.strictEqual(await run([], io), 2);
  assert.include(err.join('\n'), 'Usage: tasselli-sveltekit-tools');
  assert.strictEqual(await run(['--help'], io), 0);
  assert.include(out.join('\n'), 'Usage: tasselli-sveltekit-tools');
  assert.strictEqual(await run(['text', '--verbose'], io), 2, 'unknown option');
  assert.strictEqual(await run(['text', 'missing-directory'], io), 2, 'a path that does not exist');
  assert.strictEqual(await run(['catalogs', 'missing-directory'], io), 2);
  assert.strictEqual(await run(['lint'], io), 2);
  assert.strictEqual(await run(['catalogs'], io), 2);
  assert.strictEqual(await run(['text', '--config'], io), 2);
  assert.strictEqual(await run(['text', '--config', 'missing.js'], io), 2);
  assert.isTrue(err.length >= 4);
});
