/// <reference types="node" />
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'vite';
import { assert, test } from 'vitest';
import { requireMessages } from './require-messages.ts';

async function project(entry: string) {
  const root = await mkdtemp(join(tmpdir(), 'kit-messages-'));
  await mkdir(join(root, 'src/lib/paraglide'), { recursive: true });
  await writeFile(join(root, 'src/lib/paraglide/messages.js'), "export const app_title = () => 'Orders';\n");
  await writeFile(join(root, 'src/main.js'), entry);
  return root;
}

const bundle = (root: string) =>
  build({
    configFile: false,
    root,
    logLevel: 'silent',
    plugins: [requireMessages()],
    build: { write: false, lib: { entry: join(root, 'src/main.js'), formats: ['es'] } },
  });

test('a reference to a message the catalogs do not export fails the build', async () => {
  const root = await project("import * as m from './lib/paraglide/messages.js';\nexport const text = () => m.app_missing();\n");
  try {
    await bundle(root);
    assert.fail('the build must fail');
  } catch (error) {
    assert.match(String(error), /app_missing/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('existing messages and other undefined imports pass', async () => {
  const root = await project("import * as m from './lib/paraglide/messages.js';\nexport const text = () => m.app_title();\n");
  try {
    await bundle(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  const errors: string[] = [];
  const plugin = requireMessages();
  const onLog = plugin.onLog as (this: { error: (message: string) => never }, level: string, log: { code?: string; message: string }) => void;
  const context = { error: (message: string): never => { errors.push(message); throw new Error(message); } };
  onLog.call(context, 'warn', { code: 'IMPORT_IS_UNDEFINED', message: '"x" is not exported by "src/lib/other.js"' });
  onLog.call(context, 'warn', { code: 'CIRCULAR_DEPENDENCY', message: 'paraglide/messages.js' });
  assert.deepEqual(errors, []);
  assert.throws(() => onLog.call(context, 'warn', { code: 'IMPORT_IS_UNDEFINED', message: '"y" is not exported by "src/lib/paraglide/messages/en.js"' }));
  const custom = requireMessages({ messages: /i18n\/messages/g }).onLog as typeof onLog;
  const warning = { code: 'IMPORT_IS_UNDEFINED', message: '"z" is not exported by "src/i18n/messages.js"' };
  assert.throws(() => custom.call(context, 'warn', warning));
  assert.throws(() => custom.call(context, 'warn', warning), undefined, undefined, 'a g flag keeps no state between logs');
});
