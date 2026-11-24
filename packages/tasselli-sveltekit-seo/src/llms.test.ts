import { assert, test } from 'vitest';
import { llmsHandler, llmsPaths, markdownAlternate, markdownResponse } from './llms.ts';
import { defineRoutes } from './policy.ts';

const text = (table: Record<string, string>) => (_inputs?: unknown, options?: { locale?: string }) => table[options?.locale ?? 'en'] ?? '';
const routes = defineRoutes({
  public: ['/', { id: 'pricing', path: '/pricing', slug: { en: 'pricing', de: 'preise' } }, { id: 'doc', path: '/docs/[...rest]' }],
  localized: { locales: ['en', 'de'] },
});
const outline = {
  title: text({ en: 'Acme', de: 'Acme DE' }),
  summary: text({ en: 'Acme sells\nthings.', de: 'Acme verkauft Dinge.' }),
  sections: [
    {
      title: text({ en: 'Pages', de: 'Seiten' }),
      links: [
        { route: 'pricing', title: text({ en: 'Pricing [new]', de: 'Preise' }), description: text({ en: 'What it costs', de: 'Was es kostet' }) },
        { route: 'doc', params: { rest: 'setup' }, title: text({ en: 'Setup', de: 'Einrichtung' }) },
      ],
    },
  ],
};
const get = (path: string) => llmsHandler({ routes, origin: 'https://app.example', outline })({ url: new URL(`https://app.example${path}`) });

test('llms.txt is localized, links public URLs and does not depend on the visitor', async () => {
  const base = await get('/llms.txt');
  assert.strictEqual(await base.text(), ['# Acme', '', '> Acme sells things.', '', '## Pages', '', '- [Pricing \\[new\\]](https://app.example/en/pricing): What it costs', '- [Setup](https://app.example/en/docs/setup)', ''].join('\n'));
  const german = await get('/de/llms.txt');
  assert.include(await german.text(), '- [Preise](https://app.example/de/preise): Was es kostet');
  assert.strictEqual(german.headers.get('content-language'), 'de');
  assert.strictEqual(base.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.strictEqual(base.headers.get('vary'), null);
  assert.deepEqual(llmsPaths(routes), ['/llms.txt', '/en/llms.txt', '/de/llms.txt']);
});

test('an outline with an unknown route, or a missing message, fails loudly', async () => {
  const unknown = { ...outline, sections: [{ title: outline.title, links: [{ route: 'nope', title: outline.title }] }] };
  assert.throws(() => llmsHandler({ routes, origin: 'https://app.example', outline: unknown }), /No public route/);
  const missing = { ...outline, title: text({ en: 'Acme' }) };
  assert.throws(() => llmsHandler({ routes, origin: 'https://app.example', outline: missing })({ url: new URL('https://app.example/de/llms.txt') }), /produced no text/);
});

test('llms.txt answers 404 at a path that is not one of its paths, such as an unknown locale', async () => {
  for (const path of ['/xx/llms.txt', '/en/x/llms.txt', '/llms.txt/']) {
    const response = await get(path);
    assert.strictEqual(response.status, 404, path);
    assert.strictEqual(response.headers.get('cache-control'), 'private, no-store');
  }
});

test('a link whose parameters hold a dot segment fails instead of naming a private URL', async () => {
  for (const rest of ['../../account', 'a/..', '.', ['x', '..']]) {
    const dotted = { ...outline, sections: [{ title: outline.title, links: [{ route: 'doc', params: { rest }, title: outline.title }] }] };
    assert.throws(() => llmsHandler({ routes, origin: 'https://app.example', outline: dotted })({ url: new URL('https://app.example/llms.txt') }), /dot segment/, String(rest));
  }
});

test('markdown alternates name the .md rendition of a page', async () => {
  assert.deepEqual(markdownAlternate('/en/docs/setup'), { rel: 'alternate', type: 'text/markdown', href: '/en/docs/setup.md' });
  assert.strictEqual(markdownAlternate('/en/docs/setup/', 'https://app.example').href, 'https://app.example/en/docs/setup.md');
  assert.strictEqual(markdownAlternate('/').href, '/index.md');
  assert.throws(() => markdownAlternate('docs'), TypeError);
  assert.throws(() => markdownAlternate('/docs?x=1'), TypeError);
  const response = markdownResponse('# Setup', { locale: 'de' });
  assert.strictEqual(response.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.strictEqual(await response.text(), '# Setup');
});
