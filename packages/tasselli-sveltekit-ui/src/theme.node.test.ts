import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const css = await readFile(join(root, '../tasselli-ui-core/src/theme.css'), 'utf8');

/** The declarations of the first block whose selector contains `selector`, read from `source`. */
function block(source: string, selector: string, from = 0): Record<string, string> {
  const start = source.indexOf(selector, from);
  if (start < 0) throw new Error(`no block for ${selector}`);
  const open = source.indexOf('{', start);
  const close = source.indexOf('}', open);
  const result: Record<string, string> = {};
  for (const [, name, value] of source.slice(open + 1, close).matchAll(/(--[\w-]+):\s*([^;]+);/g)) result[name!] = value!.trim();
  return result;
}

const light = block(css, ':where(:root) {');
const darkMedia = block(css, ':where(:root:not([data-theme=\'light\'], [data-color-scheme=\'light\']))');
const darkExplicit = block(css, ':where(:root[data-theme=\'dark\'], :root[data-color-scheme=\'dark\'])');

function channel(value: number) {
  const unit = value / 255;
  return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}
function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((index) => channel(Number.parseInt(hex.slice(index, index + 2), 16)));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

describe('theme.css', () => {
  it('declares only prefixed custom properties and never the reserved accessibility ones', () => {
    for (const table of [light, darkMedia, darkExplicit]) {
      for (const name of Object.keys(table)) expect(name).toMatch(/^--kit-[a-z0-9-]{1,56}$/);
    }
    expect(Object.keys(light)).not.toContain('--font-sans');
    expect(Object.keys(light)).not.toContain('--text-scale');
    expect(light['--kit-font-family']).toContain('var(--font-sans');
  });

  it('keeps the two dark blocks identical (the system scheme and the explicit one)', () => {
    expect(darkMedia).toEqual(darkExplicit);
  });

  it('overrides in the dark blocks only properties the light block defines', () => {
    for (const name of Object.keys(darkMedia)) expect(Object.keys(light), name).toContain(name);
  });

  it('defines every custom property the components read', async () => {
    const files = (await readdir(join(root, 'src'))).filter((file) => file.endsWith('.svelte'));
    const used = new Set<string>();
    for (const file of files) for (const [, name] of (await readFile(join(root, 'src', file), 'utf8')).matchAll(/var\((--kit-[\w-]+)/g)) used.add(name!);
    // DataTable sets these two itself, from its template.
    used.delete('--kit-table-columns');
    used.delete('--kit-table-flow');
    for (const name of used) expect(Object.keys(light), name).toContain(name);
    for (const name of Object.keys(light)) expect([...used].concat(['--kit-font-mono']), `${name} is never read`).toContain(name);
  });

  it('gives a dialog the common corners and a notice the color of its text while their own properties are unset', async () => {
    for (const [name, file, use] of [
      ['--kit-dialog-radius', 'Dialog.svelte', 'border-radius: var(--kit-dialog-radius, var(--kit-radius));'],
      ['--kit-notice-border-color', 'Notice.svelte', 'border: var(--kit-border-width) solid var(--kit-notice-border-color, currentColor);'],
    ] as const) {
      expect(light[name]).toBe('initial');
      const source = await readFile(join(root, 'src', file), 'utf8');
      expect(source.split(`var(${name}`), file).toHaveLength(2);
      expect(source).toContain(use);
    }
  });

  it('colors links with their own property, and with the accent in force where they are while it is unset', async () => {
    expect(light['--kit-color-link']).toBe('initial');
    expect(Object.keys(darkMedia)).not.toContain('--kit-color-link');
    let links = 0;
    for (const file of (await readdir(join(root, 'src'))).filter((name) => name.endsWith('.svelte'))) {
      const source = await readFile(join(root, 'src', file), 'utf8');
      // The accent is a fill, a border or a mark; as the color of a text it goes through the link property.
      expect(source, file).not.toMatch(/(?<![\w-])color:\s*var\(--kit-color-accent\)/);
      for (const [use] of source.matchAll(/var\(--kit-color-link[^;]*/g)) {
        expect(use, file).toBe('var(--kit-color-link, var(--kit-color-accent))');
        links++;
      }
    }
    expect(links).toBeGreaterThanOrEqual(3);
  });

  it('keeps zero specificity so a product rule always wins', () => {
    expect(css.match(/^[^\s/*@}].*\{$/gm)?.every((selector) => selector.trimStart().startsWith(':where(')) ?? false).toBe(true);
  });

  it('marks the palette\'s active option with a ring in the focus color, not with its background alone', async () => {
    const palette = await readFile(join(root, 'src/CommandPalette.svelte'), 'utf8');
    const rule = palette.slice(palette.indexOf('.kit-palette__option[data-active] {'), palette.indexOf('}', palette.indexOf('.kit-palette__option[data-active] {')));
    expect(rule).toContain('box-shadow: inset 0 0 0 var(--kit-focus-width) var(--kit-color-focus)');
  });

  it('honors reduced motion by the system setting and by the accessibility attribute', () => {
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain("[data-motion='reduced']");
    expect(css).toContain("[data-motion='none']");
  });

  it('honors high contrast by the system setting and by the accessibility attribute', () => {
    expect(css).toContain('@media (prefers-contrast: more)');
    expect(css).toContain("[data-contrast='high']");
  });
});

describe.each([
  ['light', light],
  ['dark', { ...light, ...darkMedia }],
] as const)('contrast of the %s defaults (WCAG 2.2)', (_name, table) => {
  const text: [string, string][] = [
    ['--kit-color-text', '--kit-color-surface'],
    ['--kit-color-text-muted', '--kit-color-surface'],
    ['--kit-color-text', '--kit-color-surface-subtle'],
    ['--kit-color-text-muted', '--kit-color-surface-subtle'],
    ['--kit-color-accent-contrast', '--kit-color-accent'],
    ['--kit-color-danger-contrast', '--kit-color-danger'],
    ['--kit-color-info', '--kit-color-info-surface'],
    ['--kit-color-success', '--kit-color-success-surface'],
    ['--kit-color-warning', '--kit-color-warning-surface'],
    ['--kit-color-error', '--kit-color-error-surface'],
    ['--kit-color-error', '--kit-color-surface'],
    ['--kit-color-accent', '--kit-color-surface'],
    ['--kit-color-text', '--kit-color-option-active'],
    ['--kit-color-text-muted', '--kit-color-option-active'],
  ];
  it.each(text)('text %s on %s reaches 4.5:1', (foreground, background) => {
    expect(contrast(table[foreground]!, table[background]!)).toBeGreaterThanOrEqual(4.5);
  });

  const parts: [string, string][] = [
    ['--kit-color-border-control', '--kit-color-surface'],
    ['--kit-color-focus', '--kit-color-surface'],
    ['--kit-color-focus', '--kit-color-surface-subtle'],
    // The ring of the palette's active option, drawn inside its background.
    ['--kit-color-focus', '--kit-color-option-active'],
  ];
  it.each(parts)('component part %s on %s reaches 3:1', (foreground, background) => {
    expect(contrast(table[foreground]!, table[background]!)).toBeGreaterThanOrEqual(3);
  });
});
