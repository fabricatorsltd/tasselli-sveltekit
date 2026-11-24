import { describe, expect, it } from 'vitest';
import { checkCatalogs, findUncataloguedText } from '@fabricatorsltd/tasselli-sveltekit-tools';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitMessageKeys, kitMessages } from './messages.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('the kit catalog', () => {
  it('ships messages/en.json as a valid catalog in the reserved kit namespace', async () => {
    const issues = checkCatalogs({ en: await readFile(join(root, 'src/messages/en.json'), 'utf8') }, { namespace: 'kit', locales: ['en'], baseLocale: 'en' });
    expect(issues).toEqual([]);
  });

  it('exports the same table as the JSON file', async () => {
    expect(kitMessages).toEqual(JSON.parse(await readFile(join(root, 'src/messages/en.json'), 'utf8')));
    expect(kitMessageKeys).toEqual(Object.keys(kitMessages));
  });

  it('has no user-visible text outside the catalog in the components', async () => {
    const found = await findUncataloguedText({ root, paths: ['src'], allow: [/^[\s:*]+$/] });
    expect(found).toEqual([]);
  });

  it('uses every catalog key somewhere in the source', async () => {
    const sources = await Promise.all(
      ['Dialog', 'ConfirmDialog', 'Field', 'DataTable', 'Toast', 'Select', 'Notice', 'ErrorCode', 'context'].map((name) => readFile(join(root, 'src', name === 'context' ? 'context.ts' : `${name}.svelte`), 'utf8')),
    );
    const text = sources.join('\n');
    for (const key of kitMessageKeys) {
      // kit.notice.<kind> is built from the kind.
      const direct = text.includes(`'${key}'`) || (key.startsWith('kit.notice.') && ['info', 'success', 'warning', 'error'].includes(key.slice('kit.notice.'.length)));
      expect(direct, key).toBe(true);
    }
  });
});
