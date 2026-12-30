import { assert, test } from 'vitest';
import {
  AccessibilityApplier,
  accessibilityAttributes,
  accessibilityMarkup,
  effectiveAccessibility,
  safeCustomProperties,
  type AccessibilityOverrides,
  type AccessibilityRoot,
  type AccessibilityTheme,
  type AccessibilityWindow,
  type MediaQueryLike,
} from './accessibility.ts';

const theme: AccessibilityTheme = {
  fonts: {
    default: { stack: 'Brand Sans, system-ui, sans-serif', face: 'Brand Sans', preload: '/fonts/brand.woff2' },
    'high-legibility': { stack: "'Legible Sans', system-ui, sans-serif", face: 'Legible Sans', preload: 'https://cdn.example/legible.woff2?v=3' },
  },
  colors: ({ scheme, contrast, saturation }) => ({
    '--bg': `${scheme}-${contrast}-bg`,
    '--accent': `${scheme}-${saturation}-accent`,
  }),
};

function attributesOf(markup: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [, name, value] of markup.matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
    result[name!.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] = value!;
  }
  return result;
}

function styleOf(markup: string): Record<string, string> {
  const text = /style="([^"]*)"/.exec(markup)?.[1] ?? '';
  return Object.fromEntries(text.split('; ').filter(Boolean).map((part) => [part.slice(0, part.indexOf(':')), part.slice(part.indexOf(':') + 2)]));
}

function fakeMedia(initial: Partial<Record<'dark' | 'contrast' | 'motion' | 'forced', boolean>> = {}) {
  const state = { dark: false, contrast: false, motion: false, forced: false, ...initial };
  const listeners = new Set<() => void>();
  const query = (key: keyof typeof state): MediaQueryLike => ({
    get matches() {
      return state[key];
    },
    addEventListener: (_type, listener) => void listeners.add(listener),
    removeEventListener: (_type, listener) => void listeners.delete(listener),
  });
  const window: AccessibilityWindow = {
    matchMedia: (text) =>
      query(text.includes('color-scheme') ? 'dark' : text.includes('contrast') ? 'contrast' : text.includes('motion') ? 'motion' : 'forced'),
  };
  return {
    window,
    listeners,
    set(change: Partial<typeof state>) {
      Object.assign(state, change);
      for (const listener of [...listeners]) listener();
    },
  };
}

function fakeRoot(options: { fonts?: { loaded: Set<string>; load: (font: string) => Promise<unknown> } } = {}) {
  const dataset: Record<string, string | undefined> = {};
  const properties = new Map<string, string>();
  const removedStyles: string[] = [];
  const root: AccessibilityRoot = {
    dataset,
    style: {
      setProperty: (name: string, value: string | null) => void properties.set(name, String(value)),
      removeProperty: (name: string) => {
        const old = properties.get(name) ?? '';
        properties.delete(name);
        return old;
      },
      getPropertyValue: (name: string) => properties.get(name) ?? '',
    },
    ownerDocument: {
      ...(options.fonts ? { fonts: { check: (font: string) => options.fonts!.loaded.has(font), load: options.fonts.load } } : {}),
      getElementById: (id: string) => ({ remove: () => void removedStyles.push(id) }),
    },
  };
  return { root, dataset, properties, removedStyles };
}

// Never called: svelte-check proves the structural types accept the real browser objects.
export function acceptsTheRealBrowserTypes() {
  const applier = new AccessibilityApplier(document.documentElement, window, theme);
  applier.start({});
  applier.dispose();
}

const settle = async () => {
  for (let index = 0; index < 8; index++) await Promise.resolve();
};

test('the markup carries the data attributes and the layout variables of the preferences', () => {
  const markup = accessibilityMarkup({ textScale: 150, lineSpacing: 'wide', underlineLinks: true, motion: 'none', fontFamily: 'high-legibility' }, theme);
  const data = attributesOf(markup.attributes);
  assert.strictEqual(data.lineSpacing, 'wide');
  assert.strictEqual(data.underlineLinks, 'true');
  assert.strictEqual(data.singleKeyShortcuts, 'true', 'every value is rendered, not only the layout');
  assert.strictEqual(data.fontFamily, 'high-legibility');
  assert.strictEqual(data.motion, 'none');
  assert.deepEqual(styleOf(markup.attributes), { '--text-scale': '1.5', '--font-sans': "'Legible Sans', system-ui, sans-serif" });
  assert.match(markup.attributes, /^data-/);
  assert.strictEqual(markup.attributes.includes('<'), false);
});

test('values that depend on a media query are left out until the browser knows them', () => {
  const unknown = attributesOf(accessibilityMarkup({}, theme).attributes);
  for (const name of ['theme', 'colorScheme', 'contrast', 'motion', 'forcedColors']) assert.notProperty(unknown, name, name);
  const explicit = attributesOf(accessibilityMarkup({ colorScheme: 'dark', contrast: 'high', motion: 'reduced' }, theme).attributes);
  assert.deepEqual([explicit.theme, explicit.colorScheme, explicit.contrast, explicit.motion], ['hc-dark', 'dark', 'high', 'reduced']);
  const light = attributesOf(accessibilityMarkup({ colorScheme: 'light', contrast: 'standard' }, theme).attributes);
  assert.strictEqual(light.theme, 'light');
  assert.notProperty(light, 'motion');
});

test('the colors come as one block per media query the preferences leave open, after the product tokens by specificity', () => {
  const css = accessibilityMarkup({}, theme).colors;
  assert.match(css, /^<style id="kit-accessibility-colors">@media not \(forced-colors: active\)\{/);
  const blocks = [...css.matchAll(/(?:@media ([^{]+)\{)?:root:root\{([^}]*)\}/g)].map((match) => [match[1] ?? '', match[2]]);
  assert.deepEqual(blocks, [
    ['(not (prefers-color-scheme: dark)) and (not (prefers-contrast: more))', '--bg:light-standard-bg;--accent:light-default-accent'],
    ['(not (prefers-color-scheme: dark)) and (prefers-contrast: more)', '--bg:light-high-bg;--accent:light-default-accent'],
    ['(prefers-color-scheme: dark) and (not (prefers-contrast: more))', '--bg:dark-standard-bg;--accent:dark-default-accent'],
    ['(prefers-color-scheme: dark) and (prefers-contrast: more)', '--bg:dark-high-bg;--accent:dark-default-accent'],
  ]);
  assert.strictEqual(
    accessibilityMarkup({ colorScheme: 'dark', contrast: 'standard', saturation: 'monochrome' }, theme).colors,
    '<style id="kit-accessibility-colors">@media not (forced-colors: active){:root:root{--bg:dark-standard-bg;--accent:dark-monochrome-accent}}</style>',
    'explicit preferences need no media query',
  );
  assert.strictEqual(accessibilityMarkup({}, { fonts: theme.fonts }).colors, '', 'a theme without colors renders none');
  assert.include(accessibilityMarkup({ colorScheme: 'dark', contrast: 'standard' }, theme, { colorSelector: 'html[data-kit]' }).colors, 'html[data-kit]{');
});

test('the preload names the font of the selected family and refuses a href that is not a plain path or https URL', () => {
  assert.strictEqual(
    accessibilityMarkup({}, theme).head,
    '<link rel="preload" href="/fonts/brand.woff2" as="font" type="font/woff2" crossorigin="anonymous" />',
  );
  assert.include(accessibilityMarkup({ fontFamily: 'high-legibility' }, theme).head, 'href="https://cdn.example/legible.woff2?v=3"');
  assert.strictEqual(accessibilityMarkup({ fontFamily: 'dyslexia-oriented' }, theme).head, '', 'no font named for the choice');
  for (const href of ['//evil.example/f.woff2', 'http://cdn.example/f.woff2', 'javascript:alert(1)', '/f.woff2" onload="x', '/f woff2', 'relative/f.woff2']) {
    assert.strictEqual(accessibilityMarkup({}, { fonts: { default: { stack: 'x', preload: href } } }).head, '', href);
  }
  assert.notInclude(accessibilityMarkup({}, { fonts: { default: { stack: 'x', preload: '/f.bin' } } }).head, ' type=');
  for (const href of ['/fonts/a.constructor', '/fonts/a.toString', '/fonts/a.__proto__']) {
    assert.strictEqual(
      accessibilityMarkup({}, { fonts: { default: { stack: 'x', preload: href } } }).head,
      `<link rel="preload" href="${href}" as="font" crossorigin="anonymous" />`,
      href,
    );
  }
});

test('a theme value cannot leave its declaration, rule, comment or tag', () => {
  assert.deepEqual(
    safeCustomProperties({
      '--ok': '#112233',
      '--balanced': "var(--a, 'x (y)') [z]",
      '--semi': 'red; background: url(x)',
      '--brace': 'red}body{display:none',
      '--tag': '</style><script>alert(1)</script>',
      '--quote': 'a" onload=alert(1)',
      '--quotes-crossed': `"a'b"c'`,
      '--comment': 'red /* unclosed',
      '--escape': 'red\\',
      '--quote-open': "'open",
      '--paren-open': 'var(--x',
      '--bracket-close': 'a]',
      '--mismatch': 'f(a]',
      '--newline': 'red\nblue',
      '--empty': '',
      '--long': 'x'.repeat(501),
      'bad-name': 'red',
      '--bad name': 'red',
      '--': 'red',
      '--number': 5 as never,
      '--text-scale': '2',
      '--font-sans': 'serif',
    }),
    { '--ok': '#112233', '--balanced': "var(--a, 'x (y)') [z]" },
  );
  assert.deepEqual(safeCustomProperties({ '--double': '"Brand Sans", "a;b"' }), {}, 'a semicolon is refused even inside quotes');
  const hostile: AccessibilityTheme = {
    fonts: { default: { stack: 'x"; onload="alert(1)' } },
    colors: () => ({ '--a': '</style><script>alert(1)</script>', '--b': 'red}', '--ok': 'blue' }),
  };
  const markup = accessibilityMarkup({ colorScheme: 'light', contrast: 'standard' }, hostile);
  assert.notInclude(markup.colors, '<script');
  assert.notInclude(markup.colors, '</style><');
  assert.strictEqual(markup.colors, '<style id="kit-accessibility-colors">@media not (forced-colors: active){:root:root{--ok:blue}}</style>');
  assert.strictEqual(styleOf(markup.attributes)['--font-sans'], 'system-ui, sans-serif', 'an unsafe stack falls back');
  assert.notInclude(markup.attributes, 'onload');
});

test('a value that would swallow the next block is dropped and the next block survives', () => {
  const swallowing: AccessibilityTheme = {
    colors: ({ contrast }): Record<string, string> => (contrast === 'high' ? { '--bg': 'var(--x', '--ink': 'red\\', '--ok': 'white' } : { '--bg': "'open", '--ok': 'black' }),
  };
  const css = accessibilityMarkup({ colorScheme: 'light' }, swallowing).colors;
  assert.strictEqual(
    css,
    '<style id="kit-accessibility-colors">@media not (forced-colors: active){@media (not (prefers-contrast: more)){:root:root{--ok:black}}@media (prefers-contrast: more){:root:root{--ok:white}}}</style>',
  );
  assert.strictEqual(accessibilityMarkup({}, { fonts: { default: { stack: "'open, serif" } } }).attributes.includes("'open"), false, 'an unbalanced font stack falls back');
  assert.strictEqual(accessibilityMarkup({}, swallowing, { colorSelector: 'html[data-x' }).colors, '', 'an unbalanced selector fails the markup');
});

test('a failure leaves the markup empty and is reported, never thrown into the render', () => {
  const errors: unknown[] = [];
  const empty = { attributes: '', head: '', colors: '' };
  assert.deepEqual(accessibilityMarkup({ textScale: 130 }, theme, { onError: (error) => errors.push(error) }), empty);
  assert.deepEqual(accessibilityMarkup({}, theme, { colorSelector: 'a{}b', onError: (error) => errors.push(error) }), empty);
  assert.lengthOf(errors, 2);
  assert.deepEqual(accessibilityMarkup({ textScale: 130 }), empty, 'without onError too');
  assert.deepEqual(accessibilityMarkup('{"textScale":150}'), empty, 'a value that is not a plain object');
  assert.deepEqual(accessibilityMarkup(JSON.parse('{"__proto__":{"textScale":150}}')), empty, 'an unknown key');
  const throwing: AccessibilityTheme = { colors: () => { throw new Error('theme broke'); } };
  const markup = accessibilityMarkup({}, throwing);
  assert.strictEqual(markup.colors, '', 'a throwing theme leaves the product stylesheet in charge');
  assert.match(markup.attributes, /data-line-spacing="default"/);
  assert.deepEqual(accessibilityMarkup(undefined), accessibilityMarkup({}), 'no preferences means the defaults');
});

test('a property one scheme and contrast sets never stays active under another, as in the applier', async () => {
  const uneven: AccessibilityTheme = {
    colors: ({ scheme, contrast }): Record<string, string> =>
      scheme === 'dark' && contrast === 'standard' ? { '--bg': 'black', '--shadow': 'grey' } : { '--bg': `${scheme}-${contrast}` },
  };
  const css = accessibilityMarkup({}, uneven).colors;
  const blocks = [...css.matchAll(/@media ([^{]+)\{:root:root\{([^}]*)\}/g)].map((match) => [match[1], match[2]]);
  const shadow = blocks.filter(([, body]) => body!.includes('--shadow'));
  assert.deepEqual(shadow, [['(prefers-color-scheme: dark) and (not (prefers-contrast: more))', '--bg:black;--shadow:grey']]);
  assert.lengthOf(blocks, 4);
  const media = fakeMedia({ dark: true });
  const { root, properties } = fakeRoot();
  const applier = new AccessibilityApplier(root, media.window, uneven);
  applier.start({});
  assert.strictEqual(properties.get('--shadow'), 'grey');
  media.set({ contrast: true });
  assert.isFalse(properties.has('--shadow'), 'the applier drops it under dark and more contrast, like the media queries');
  assert.strictEqual(properties.get('--bg'), 'dark-high');
});

test('a font stack with double-quoted families reaches the server markup and the applier alike', async () => {
  const quoted: AccessibilityTheme = {
    fonts: { default: { stack: '"Product Sans", system-ui, sans-serif', preload: '/fonts/product-sans.woff2' } },
    colors: () => ({ '--heading-font': '"Product Sans", serif' }),
  };
  const markup = accessibilityMarkup({ colorScheme: 'light', contrast: 'standard' }, quoted);
  assert.include(markup.attributes, 'style="--text-scale: 1; --font-sans: &quot;Product Sans&quot;, system-ui, sans-serif"');
  assert.include(markup.head, 'href="/fonts/product-sans.woff2"');
  assert.include(markup.colors, '{--heading-font:"Product Sans", serif}');
  const { root, properties } = fakeRoot();
  const applier = new AccessibilityApplier(root, fakeMedia().window, quoted);
  applier.start({ colorScheme: 'light', contrast: 'standard' });
  await settle();
  assert.strictEqual(properties.get('--font-sans'), '"Product Sans", system-ui, sans-serif');
  assert.strictEqual(properties.get('--heading-font'), '"Product Sans", serif');
  assert.strictEqual(styleOf(markup.attributes)['--font-sans']!.replaceAll('&quot;', '"'), properties.get('--font-sans'));
});

test('markup values are escaped for the attribute they land in', () => {
  const markup = accessibilityMarkup({}, { fonts: { default: { stack: "A & B, 'C'" } } });
  assert.include(markup.attributes, "--font-sans: A &amp; B, 'C'");
});

test('first paint and hydration agree: every attribute and variable the server renders is the one the applier writes', async () => {
  const cases: [AccessibilityOverrides, Partial<Record<'dark' | 'contrast' | 'motion' | 'forced', boolean>>][] = [
    [{}, {}],
    [{ textScale: 175, lineSpacing: 'wider', fontWeight: 'bold', fontFamily: 'high-legibility', underlineLinks: true, readingGuide: 'mask' }, { dark: true }],
    [{ colorScheme: 'dark', contrast: 'high', motion: 'none', saturation: 'monochrome', cursorSize: 'large' }, { contrast: false }],
    [{ colorScheme: 'light', motion: 'reduced', singleKeyShortcuts: false, hideDecorativeImages: true }, { dark: true, contrast: true, motion: true }],
  ];
  for (const [overrides, media] of cases) {
    const server = accessibilityMarkup(overrides, theme);
    const { root, dataset, properties } = fakeRoot();
    const applier = new AccessibilityApplier(root, fakeMedia(media).window, theme);
    applier.start(overrides);
    await settle();
    for (const [name, value] of Object.entries(attributesOf(server.attributes))) {
      assert.strictEqual(dataset[name], value, `data-${name} for ${JSON.stringify(overrides)}`);
    }
    for (const [name, value] of Object.entries(styleOf(server.attributes))) {
      assert.strictEqual(properties.get(name), value, `${name} for ${JSON.stringify(overrides)}`);
    }
    // The server block that matches the browser's media state sets what the applier writes inline.
    const effective = effectiveAccessibility(overrides);
    const scheme = effective.colorScheme === 'system' ? (media.dark ? 'dark' : 'light') : effective.colorScheme;
    const contrast = effective.contrast === 'system' ? (media.contrast ? 'high' : 'standard') : effective.contrast;
    assert.strictEqual(properties.get('--bg'), `${scheme}-${contrast}-bg`);
    assert.strictEqual(properties.get('--accent'), `${scheme}-${effective.saturation}-accent`);
  }
});

test('the attribute function leaves out what it cannot know and adds what the media state says', () => {
  const value = effectiveAccessibility({});
  assert.notProperty(accessibilityAttributes(value), 'forcedColors');
  const known = accessibilityAttributes(value, { dark: true, highContrast: true, reducedMotion: true, forcedColors: true });
  assert.deepEqual([known.theme, known.motion, known.forcedColors], ['hc-dark', 'reduced', 'true']);
  assert.strictEqual(accessibilityAttributes(value, { dark: false, highContrast: false, reducedMotion: false }).motion, 'standard');
});

test('the applier follows media queries live, drops the server stylesheet and stops after dispose', () => {
  const media = fakeMedia();
  const { root, dataset, properties, removedStyles } = fakeRoot();
  const applier = new AccessibilityApplier(root, media.window, theme);
  applier.start({});
  assert.deepEqual([dataset.theme, dataset.motion, dataset.forcedColors], ['light', 'standard', 'false']);
  assert.deepEqual(removedStyles, ['kit-accessibility-colors']);
  assert.strictEqual(properties.get('--bg'), 'light-standard-bg');
  media.set({ dark: true, contrast: true });
  assert.deepEqual([dataset.theme, dataset.contrast], ['hc-dark', 'high']);
  assert.strictEqual(properties.get('--bg'), 'dark-high-bg');
  media.set({ forced: true });
  assert.strictEqual(dataset.forcedColors, 'true');
  assert.isFalse(properties.has('--bg'), 'forced colors replace the palette');
  media.set({ forced: false, motion: true });
  assert.strictEqual(dataset.motion, 'reduced');
  applier.dispose();
  assert.strictEqual(media.listeners.size, 0);
  media.set({ dark: false });
  assert.strictEqual(dataset.theme, 'hc-dark', 'no more updates');
});

test('a theme color cannot take over the text scale or the font family the Kit writes', () => {
  const colliding: AccessibilityTheme = { colors: () => ({ '--text-scale': '3', '--font-sans': 'serif', '--bg': 'white' }) };
  const markup = accessibilityMarkup({ colorScheme: 'light', contrast: 'standard', textScale: 150 }, colliding);
  assert.strictEqual(markup.colors, '<style id="kit-accessibility-colors">@media not (forced-colors: active){:root:root{--bg:white}}</style>');
  const media = fakeMedia();
  const { root, properties } = fakeRoot();
  const applier = new AccessibilityApplier(root, media.window, colliding);
  applier.start({ textScale: 150 });
  media.set({ dark: true });
  assert.strictEqual(properties.get('--text-scale'), '1.5');
  assert.strictEqual(properties.get('--font-sans'), 'system-ui, sans-serif');
  assert.strictEqual(properties.get('--bg'), 'white');
});

test('a later theme replaces the earlier palette and a throwing theme leaves no colors behind', () => {
  const { root, properties } = fakeRoot();
  const applier = new AccessibilityApplier(root, fakeMedia().window, theme);
  applier.start({});
  assert.isTrue(properties.has('--accent'));
  applier.update({}, { colors: () => ({ '--other': 'red', '--unsafe': 'a;b' }) });
  assert.isFalse(properties.has('--accent'), 'the first palette is gone');
  assert.strictEqual(properties.get('--other'), 'red');
  assert.isFalse(properties.has('--unsafe'));
  applier.update({}, { colors: () => { throw new Error('broke'); } });
  assert.isFalse(properties.has('--other'));
});

test('invalid overrides throw before anything changes and an applier that was not started writes nothing', () => {
  const { root, dataset } = fakeRoot();
  const applier = new AccessibilityApplier(root, fakeMedia().window, theme);
  applier.update({ textScale: 150 });
  assert.deepEqual(dataset, {});
  applier.start({ textScale: 150 });
  assert.throws(() => applier.update({ textScale: 130 } as never));
  assert.throws(() => applier.start({ motion: 'fast' } as never));
  assert.strictEqual(dataset.lineSpacing, 'default');
});

test('a font that is not loaded keeps the current family until its file arrives, and the server family stays', async () => {
  let finish!: () => void;
  const loaded = new Set<string>();
  const loads: string[] = [];
  const { root, dataset, properties } = fakeRoot({
    fonts: {
      loaded,
      load: (font) => {
        loads.push(font);
        return new Promise<void>((resolve) => (finish = resolve));
      },
    },
  });
  // The server rendered the default family: its variable and attribute are already on <html>.
  properties.set('--font-sans', 'Brand Sans, system-ui, sans-serif');
  dataset.fontFamily = 'default';
  const applier = new AccessibilityApplier(root, fakeMedia().window, theme);
  applier.start({});
  await settle();
  assert.deepEqual(loads, [], 'the family the server rendered needs no wait');

  applier.update({ fontFamily: 'high-legibility' });
  await settle();
  assert.deepEqual(loads, ['1em "Legible Sans"']);
  assert.strictEqual(dataset.fontFamily, 'default', 'text keeps its font while the file loads');
  assert.strictEqual(properties.get('--font-sans'), 'Brand Sans, system-ui, sans-serif');
  finish();
  await settle();
  assert.strictEqual(dataset.fontFamily, 'high-legibility');
  assert.strictEqual(properties.get('--font-sans'), "'Legible Sans', system-ui, sans-serif");
});

test('a failed font load switches anyway; a choice undone while loading is not applied; a loaded face switches at once', async () => {
  let fail!: () => void;
  const loaded = new Set<string>(['1em "Legible Sans"']);
  const { root, dataset } = fakeRoot({ fonts: { loaded, load: () => new Promise((_, reject) => (fail = () => reject(new Error('404')))) } });
  const applier = new AccessibilityApplier(root, fakeMedia().window, theme);
  applier.start({ fontFamily: 'high-legibility' });
  await settle();
  assert.strictEqual(dataset.fontFamily, 'high-legibility', 'already loaded');

  loaded.clear();
  applier.update({});
  await settle();
  applier.update({ fontFamily: 'high-legibility' });
  applier.update({ fontFamily: 'dyslexia-oriented' }, { fonts: { 'dyslexia-oriented': { stack: 'Dys, sans-serif', face: 'Dys' } } });
  await settle();
  applier.update({});
  fail();
  await settle();
  assert.strictEqual(dataset.fontFamily, 'default');

  const failing = new AccessibilityApplier(fakeRoot({ fonts: { loaded: new Set(), load: () => Promise.reject(new Error('404')) } }).root, fakeMedia().window, theme);
  failing.start({ fontFamily: 'high-legibility' });
  await settle();
});

test('a theme value cannot make the browser call another host, and local ones still pass', () => {
  const refused = [
    'url(https://cdn.example/x.png)',
    'URL("//cdn.example/x.png")',
    "url('http:cdn.example/x.png')",
    'image-set("https://cdn.example/x.png" 1x)',
    '-webkit-image-set(url(//cdn.example/x.png) 1x)',
    'src("https://cdn.example/x.png")',
    'image-set(var(--b) 1x)',
    'linear-gradient(red, blue), url( https://cdn.example/x.png )',
  ];
  for (const value of refused) assert.deepEqual(safeCustomProperties({ '--a': value }), {}, value);
  const passes = ['#0a0a0a', 'rgb(0 0 0 / 0.5)', 'var(--brand, #fff)', 'linear-gradient(90deg, var(--a), #fff 50%)', 'url(/textures/paper.png)', 'url(data:,x)', '"Product Sans", system-ui, sans-serif', `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3C/svg%3E")`, 'linear-gradient(var(--a), #fff), url(/textures/paper.png)'];
  for (const value of passes) assert.deepEqual(safeCustomProperties({ '--a': value }), { '--a': value }, value);
});
