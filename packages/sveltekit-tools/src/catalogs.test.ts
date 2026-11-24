/// <reference types="node" />
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test } from 'vitest';
import { checkCatalogDirectory, checkCatalogs, placeholders } from './catalogs.ts';

const json = (value: unknown) => JSON.stringify(value, null, 2);
const summary = (issues: ReturnType<typeof checkCatalogs>) => issues.map((issue) => [issue.code, issue.locale, issue.key].filter(Boolean).join(' '));

const plural = [
  {
    declarations: ['input count', 'local countPlural = count: plural'],
    selectors: ['countPlural'],
    match: { 'countPlural=one': '{count} item', 'countPlural=*': '{count} items' },
  },
];

test('a consistent catalog set has no issues', () => {
  const files = {
    en: json({ $schema: 'https://inlang.com/schema/inlang-message-format', 'app.title': 'Orders', 'app.greeting': 'Hello {name}', 'app.items': plural }),
    de: json({ 'app.title': 'Bestellungen', 'app.greeting': 'Hallo {name}', 'app.items': plural }),
  };
  assert.deepEqual(checkCatalogs(files, { namespace: 'app', locales: ['en', 'de'], baseLocale: 'en' }), []);
});

test('every locale has the same keys, in both directions', () => {
  const files = { en: json({ 'a.one': 'One', 'a.two': 'Two' }), de: json({ 'a.one': 'Eins', 'a.three': 'Drei' }) };
  assert.deepEqual(summary(checkCatalogs(files)), [
    'CatalogMissingKey de a.two',
    'CatalogMissingKey en a.three',
  ]);
});

test('placeholders must be valid and agree with the base locale', () => {
  const files = {
    en: json({ 'a.hello': 'Hello {name}', 'a.items': plural }),
    de: json({ 'a.hello': 'Hallo {user}', 'a.items': [{ ...plural[0], declarations: ['input total', 'local countPlural = total: plural'], match: { 'countPlural=*': '{total}' } }] }),
    it: json({ 'a.hello': 'Ciao {name', 'a.items': plural }),
  };
  assert.deepEqual(summary(checkCatalogs(files, { baseLocale: 'en' })), [
    'CatalogPlaceholder it a.hello',
    'CatalogPlaceholderMismatch de a.hello',
    'CatalogPlaceholderMismatch de a.items',
  ], 'an invalid value is reported once, not also as missing');
});

test('values are non-empty plain text', () => {
  const files = { en: json({ 'a.empty': '', 'a.blank': '   ', 'a.html': 'Click <b>here</b>', 'a.control': 'Tab\there', 'a.number': 3, 'a.object': { x: 1 } }) };
  assert.deepEqual(summary(checkCatalogs(files)), [
    'CatalogText en a.empty',
    'CatalogText en a.blank',
    'CatalogHtml en a.html',
    'CatalogText en a.control',
    'CatalogValue en a.number',
    'CatalogValue en a.object',
  ]);
  assert.deepEqual([...placeholders('Use \\{braces\\} for {name}')], ['name'], 'escaped braces are text');
});

test('keys: duplicates, shape and namespace', () => {
  const files = { en: '{\n  "app.title": "One",\n  "app.title": "Two",\n  "other.key": "x",\n  "bad key": "y"\n}' };
  assert.deepEqual(summary(checkCatalogs(files, { namespace: 'app' })), [
    'CatalogDuplicateKey en app.title',
    'CatalogKey en other.key',
    'CatalogKey en bad key',
  ]);
});

test('complex messages need declared inputs, valid selectors and a catch-all', () => {
  const broken = (change: Record<string, unknown>) => json({ 'a.items': [{ ...plural[0], ...change }] });
  for (const [change, label] of [
    [{ match: { 'countPlural=one': '{count} item' } }, 'no catch-all'],
    [{ selectors: ['missing'] }, 'unknown selector'],
    [{ declarations: ['input count', 'something else'] }, 'unsupported declaration'],
    [{ match: { 'countPlural=lots': 'x', 'countPlural=*': 'y' } }, 'not a plural category'],
    [{ match: { 'countPlural=*': '{other}' } }, 'undeclared placeholder'],
  ] as const) {
    const issues = checkCatalogs({ en: broken(change) });
    assert.strictEqual(issues.length, 1, label);
    assert.match(issues[0]!.code, /CatalogVariant|CatalogPlaceholder/, label);
  }
});

test('file names are locales; required locales are present; broken JSON is reported', () => {
  assert.deepEqual(summary(checkCatalogs({ en: '{', English: json({}) }, { locales: ['en', 'de'] })), [
    'CatalogLocale English',
    'CatalogMissingLocale de',
    'CatalogJson en',
  ]);
  assert.deepEqual(summary(checkCatalogs({ en: '[]' })), ['CatalogJson en']);
});

test('a missing base locale, an empty set and case-variant locales are reported', () => {
  assert.deepEqual(summary(checkCatalogs({ de: json({ 'a.one': 'Eins' }) }, { baseLocale: 'en' })), ['CatalogMissingLocale en']);
  assert.deepEqual(summary(checkCatalogs({})), ['CatalogMissingLocale']);
  assert.deepEqual(summary(checkCatalogs({ 'en-US': json({}), 'en-us': json({}) })), ['CatalogLocale en-us']);
  assert.deepEqual(summary(checkCatalogs({ en: json({ 'a.items': [{ ...plural[0], junk: true }] }) })), ['CatalogVariant en a.items'], 'no extra members');
});

test('checkCatalogDirectory reads {locale}.json files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kit-catalogs-'));
  try {
    await writeFile(join(directory, 'en.json'), json({ 'a.one': 'One' }));
    await writeFile(join(directory, 'de.json'), json({}));
    await writeFile(join(directory, 'notes.txt'), 'ignored');
    assert.deepEqual(summary(await checkCatalogDirectory(directory)), ['CatalogMissingKey de a.one']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
