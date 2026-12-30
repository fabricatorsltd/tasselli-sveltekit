import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { kitMessageKeys } from './messages.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const doc = await readFile(join(root, '../../docs/content/ui.md'), 'utf8');
const ceremonies = await readFile(join(root, '../../docs/content/ceremonies-ui.md'), 'utf8').catch(() => '');
const notifications = await readFile(join(root, '../../docs/content/notifications-ui.md'), 'utf8');
const webhooks = await readFile(join(root, '../../docs/content/webhooks.md'), 'utf8');
const workflows = await readFile(join(root, '../../docs/content/workflows.md'), 'utf8');
const search = await readFile(join(root, '../../docs/content/search-ui.md'), 'utf8');
const css = await readFile(join(root, '../tasselli-ui-core/src/theme.css'), 'utf8');

describe('the examples of the guides', () => {
  it('give the client of a screen the state of its page', async () => {
    const guides = join(root, '../../docs/content');
    for (const name of await readdir(guides)) {
      for (const [block] of (await readFile(join(guides, name), 'utf8')).matchAll(/```svelte\n.*?\n```/gs)) expect(block, name).not.toMatch(/createClient\((?!\{ state:)|\$lib\/client/);
    }
  });
});

describe('docs/content/ui.md', () => {
  it('documents every theme property of theme.css in its table, and only those', () => {
    const open = css.indexOf('{', css.indexOf(':where(:root) {'));
    const defined = [...css.slice(open + 1, css.indexOf('}', open)).matchAll(/(--kit-[\w-]+):/g)].map((match) => match[1]);
    const documented = [...doc.matchAll(/^\| `(--kit-[\w-]+)` \|/gm)].map((match) => match[1]);
    expect(documented).toEqual(defined);
  });

  it('documents the default of each theme property', () => {
    for (const [, name, value] of css.slice(css.indexOf('{'), css.indexOf('}')).matchAll(/(--kit-[\w-]+):\s*([^;]+);/g)) {
      expect(doc, name).toContain(`| \`${name}\` | \`${value!.trim()}\` |`);
    }
  });

  it('lists every catalog key in ui.md, ceremonies-ui.md, notifications-ui.md, webhooks.md, workflows.md or search-ui.md', () => {
    for (const key of kitMessageKeys) {
      const short = key.startsWith('kit.notice.') && /\.(info|success|warning|error)$/.test(key) ? '`kit.notice.info`, `.success`' : `\`${key}\``;
      expect(doc + ceremonies + notifications + webhooks + workflows + search, key).toContain(short);
    }
  });
});
