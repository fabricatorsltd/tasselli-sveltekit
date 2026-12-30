import { describe, expect, it } from 'vitest';
import { checkCatalogs, findUncataloguedText } from '@tasselli/sveltekit-tools';
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kitMessageKeys, kitMessages } from './messages.js';
import { kitMessagesIt } from './messages-it.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const core = join(root, '../tasselli-ui-core');

describe('the kit catalog', () => {
  it('ships messages/en.json as a valid catalog in the reserved kit namespace', async () => {
    const issues = checkCatalogs({ en: await readFile(join(core, 'src/messages/en.json'), 'utf8') }, { namespace: 'kit', locales: ['en'], baseLocale: 'en' });
    expect(issues).toEqual([]);
  });

  it('exports the same table as the JSON file', async () => {
    expect(kitMessages).toEqual(JSON.parse(await readFile(join(core, 'src/messages/en.json'), 'utf8')));
    expect(kitMessageKeys).toEqual(Object.keys(kitMessages));
  });

  it('ships messages/it.json with exactly the keys, placeholders and order of the English catalog', async () => {
    const en = await readFile(join(core, 'src/messages/en.json'), 'utf8');
    const all = JSON.parse(await readFile(join(core, 'src/messages/it.json'), 'utf8')) as Record<string, string>;
    expect(Object.keys(all).filter((key) => !(key in kitMessages))).toEqual([]);
    const it = all;
    expect(checkCatalogs({ en, it: JSON.stringify(it) }, { namespace: 'kit', locales: ['en', 'it'], baseLocale: 'en' })).toEqual([]);
    expect(checkCatalogs({ it: JSON.stringify(all) }, { namespace: 'kit', locales: ['it'], baseLocale: 'it' })).toEqual([]);
    expect(Object.keys(it)).toEqual(Object.keys(kitMessages));
    expect(kitMessagesIt).toEqual(all);
    const placeholders = (text: string) => [...text.matchAll(/(?<!\\)\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => match[1]).sort();
    for (const key of kitMessageKeys) expect(placeholders(it[key]!), key).toEqual(placeholders(kitMessages[key]));
  });

  it('has no user-visible text outside the catalog in the components', async () => {
    const found = await findUncataloguedText({ root, paths: ['src'], allow: [/^[\s:*]+$/] });
    expect(found).toEqual([]);
  });

  it('uses every catalog key somewhere in the source', async () => {
    // Every component and every plain-TypeScript module that can ask the catalog for text.
    const sources: string[] = [];
    for (const folder of [root, core]) {
      const files = (await readdir(join(folder, 'src'))).filter((name) => /^[A-Za-z]+\.(svelte|ts)$/.test(name) && !name.endsWith('.d.ts') && !/\.test\./.test(name));
      sources.push(...(await Promise.all(files.map((name) => readFile(join(folder, 'src', name), 'utf8')))));
    }
    const text = sources.join('\n');
    for (const key of kitMessageKeys) {
      // kit.notice.<kind> is built from the kind.
      const direct = text.includes(`'${key}'`) || (key.startsWith('kit.notice.') && ['info', 'success', 'warning', 'error'].includes(key.slice('kit.notice.'.length)));
      expect(direct, key).toBe(true);
    }
  });
});

describe('the optional peer', () => {
  it('is imported only by the accessibility panel and the preferences editor, so the other components load without it', async () => {
    const importing: string[] = [];
    for (const [folder, presentation] of [[root, '@tasselli/sveltekit-presentation'], [core, "from '@tasselli/presentation"]] as const) {
      const files = (await readdir(join(folder, 'src'))).filter((name) => /\.(svelte|ts)$/.test(name) && !/\.test\./.test(name));
      for (const name of files) if ((await readFile(join(folder, 'src', name), 'utf8')).includes(presentation)) importing.push(name);
    }
    expect(importing.sort()).toEqual(['AccessibilityPanel.svelte', 'accessibility-props.ts', 'preferences.ts']);
  });
});
