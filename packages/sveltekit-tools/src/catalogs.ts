import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// Message catalog rules for inlang message-format files ({locale}.json): a flat object of key to pattern or complex
// message. Every locale has the same keys, placeholders are valid and agree across locales, and no value is empty.
// Every problem is reported, not only the first one.

export type CatalogIssueCode =
  | 'CatalogLocale'
  | 'CatalogMissingLocale'
  | 'CatalogJson'
  | 'CatalogDuplicateKey'
  | 'CatalogKey'
  | 'CatalogValue'
  | 'CatalogText'
  | 'CatalogHtml'
  | 'CatalogPlaceholder'
  | 'CatalogVariant'
  | 'CatalogMissingKey'
  | 'CatalogPlaceholderMismatch';

export interface CatalogIssue {
  code: CatalogIssueCode;
  message: string;
  locale?: string;
  key?: string;
}

export interface CatalogCheckOptions {
  /** When set, every key must start with `<namespace>.`. */
  namespace?: string;
  /** Locales that must be present. Without it, the locales found are checked against each other. */
  locales?: readonly string[];
  /** The locale others are compared with for placeholders. Defaults to the first of `locales`, else the first found. */
  baseLocale?: string;
}

const pluralCategories = ['zero', 'one', 'two', 'few', 'many', 'other'];
const placeholderName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const keyPattern = /^[A-Za-z0-9_][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_][A-Za-z0-9_-]*)*$/;
const localePattern = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

class RuleError extends Error {
  constructor(
    readonly code: CatalogIssueCode,
    message: string,
  ) {
    super(message);
  }
}

function rule(condition: unknown, code: CatalogIssueCode, message: string): asserts condition {
  if (!condition) throw new RuleError(code, message);
}

// Members of the root object in source order, duplicates included (JSON.parse keeps only the last one). Nested
// objects are skipped, so complex messages repeating "declarations" are not duplicates.
function rootMembers(text: string): string[] {
  const members: string[] = [];
  let depth = 0;
  let index = 0;
  let expectKey = false;
  while (index < text.length) {
    const character = text[index];
    if (character === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      const token = text.slice(index, end + 1);
      index = end + 1;
      if (depth === 1 && expectKey) {
        let next = index;
        while (/\s/.test(text[next] ?? '')) next++;
        if (text[next] === ':') members.push(JSON.parse(token) as string);
      }
      continue;
    }
    if (character === '{' || character === '[') {
      depth++;
      expectKey = character === '{' && depth === 1;
    } else if (character === '}' || character === ']') depth--;
    else if (character === ',' && depth === 1) expectKey = true;
    else if (character === ':' && depth === 1) expectKey = false;
    index++;
  }
  return members;
}

/** Checks one text pattern and returns its placeholder names. Only `\{` and `\}` are escapes. */
export function placeholders(value: string): Set<string> {
  rule(value.trim().length > 0, 'CatalogText', 'Message is empty.');
  rule(value.normalize('NFC') === value && !/[\p{Cc}\p{Cf}]/u.test(value), 'CatalogText', 'Message is not NFC text, or contains control or format characters.');
  rule(!/<[A-Za-z/!]/.test(value), 'CatalogHtml', 'Messages are plain text, not HTML.');
  const names = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const current = value[index];
    if (current === '\\' && (value[index + 1] === '{' || value[index + 1] === '}')) {
      index++;
      continue;
    }
    if (current === '{') {
      let end = index + 1;
      while (end < value.length && value[end] !== '{' && value[end] !== '}') end++;
      rule(end < value.length && value[end] === '}' && placeholderName.test(value.slice(index + 1, end)), 'CatalogPlaceholder', 'Invalid placeholder or unbalanced brace.');
      names.add(value.slice(index + 1, end));
      index = end;
      continue;
    }
    rule(current !== '}', 'CatalogPlaceholder', 'Invalid placeholder or unbalanced brace.');
  }
  return names;
}

interface Signature {
  inputs: Set<string>;
  selectors: Set<string> | null;
}

// The inlang complex message subset: input and plural declarations, selectors, literal or plural-category matches and
// a catch-all variant.
function complexMessage(value: unknown[]): Signature {
  const message = value[0] as Record<string, unknown> | undefined;
  rule(
    value.length === 1 && message && typeof message === 'object' && !Array.isArray(message) &&
      Object.keys(message).length === 3 && Array.isArray(message.declarations) && Array.isArray(message.selectors) &&
      message.match !== null && typeof message.match === 'object' && !Array.isArray(message.match),
    'CatalogVariant',
    'A complex message is one object with declarations, selectors and match.',
  );
  const inputs = new Set<string>();
  const plurals = new Map<string, string>();
  rule(message.declarations.length > 0, 'CatalogVariant', 'A complex message declares its inputs.');
  for (const declaration of message.declarations as unknown[]) {
    const text = typeof declaration === 'string' ? declaration : '';
    const input = /^input ([A-Za-z_][A-Za-z0-9_]*)$/.exec(text);
    const plural = /^local ([A-Za-z_][A-Za-z0-9_]*) = ([A-Za-z_][A-Za-z0-9_]*): plural$/.exec(text);
    if (input) {
      rule(!inputs.has(input[1]!) && !plurals.has(input[1]!), 'CatalogVariant', 'Duplicate declaration.');
      inputs.add(input[1]!);
    } else if (plural) {
      rule(!inputs.has(plural[1]!) && !plurals.has(plural[1]!), 'CatalogVariant', 'Duplicate declaration.');
      plurals.set(plural[1]!, plural[2]!);
    } else throw new RuleError('CatalogVariant', 'Unsupported declaration.');
  }
  rule([...plurals.values()].every((source) => inputs.has(source)), 'CatalogVariant', 'A plural declaration must read a declared input.');
  const selectors = (message.selectors as unknown[]).map((selector) => (typeof selector === 'string' ? selector : ''));
  rule(
    selectors.length > 0 && new Set(selectors).size === selectors.length && selectors.every((selector) => inputs.has(selector) || plurals.has(selector)),
    'CatalogVariant',
    'Selectors must name declared inputs or plurals.',
  );
  const variants = new Set<string>();
  let catchAll = false;
  for (const [variant, text] of Object.entries(message.match as Record<string, unknown>)) {
    const parts = variant.split(',').map((part) => part.trim());
    rule(!variants.has(parts.join(',')) && parts.length === selectors.length && typeof text === 'string', 'CatalogVariant', 'Each variant matches every selector once.');
    variants.add(parts.join(','));
    let all = true;
    parts.forEach((part, index) => {
      const pair = part.split('=');
      rule(pair.length === 2 && pair[0] === selectors[index], 'CatalogVariant', 'Variant selectors follow the selector order.');
      const match = pair[1]!;
      all &&= match === '*';
      rule(
        match === '*' || (plurals.has(selectors[index]!) ? pluralCategories.includes(match) : /^[A-Za-z0-9_-]{1,40}$/.test(match)),
        'CatalogVariant',
        'Invalid variant match.',
      );
    });
    catchAll ||= all;
    rule([...placeholders(text)].every((name) => inputs.has(name)), 'CatalogPlaceholder', 'A variant placeholder must name a declared input.');
  }
  rule(variants.size > 0 && catchAll, 'CatalogVariant', 'A complex message needs a catch-all variant.');
  return { inputs, selectors: new Set(selectors.map((selector) => plurals.get(selector) ?? selector)) };
}

interface ParsedCatalog {
  /** Every key present, valid or not, so an invalid value is not also reported as missing. */
  keys: Set<string>;
  signatures: Map<string, Signature>;
}

function parseCatalog(text: string, locale: string, namespace: string | undefined, issues: CatalogIssue[]): ParsedCatalog | undefined {
  let catalog: unknown;
  try {
    catalog = JSON.parse(text);
  } catch {
    issues.push({ code: 'CatalogJson', locale, message: 'Catalog is not valid JSON.' });
    return undefined;
  }
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) {
    issues.push({ code: 'CatalogJson', locale, message: 'A catalog is a flat JSON object.' });
    return undefined;
  }
  const seen = new Set<string>();
  for (const member of rootMembers(text)) {
    if (seen.has(member)) issues.push({ code: 'CatalogDuplicateKey', locale, key: member, message: 'Duplicate message key.' });
    seen.add(member);
  }
  const signatures = new Map<string, Signature>();
  const keys = new Set<string>();
  for (const [key, value] of Object.entries(catalog as Record<string, unknown>)) {
    if (key === '$schema' && typeof value === 'string') continue;
    keys.add(key);
    try {
      rule(keyPattern.test(key), 'CatalogKey', 'Message key is not dot-separated letters, digits, _ and -.');
      rule(!namespace || key.startsWith(`${namespace}.`), 'CatalogKey', `Message key is outside the ${namespace} namespace.`);
      if (typeof value === 'string') signatures.set(key, { inputs: placeholders(value), selectors: null });
      else if (Array.isArray(value)) signatures.set(key, complexMessage(value));
      else throw new RuleError('CatalogValue', 'A message is a string or a complex message.');
    } catch (error) {
      if (!(error instanceof RuleError)) throw error;
      issues.push({ code: error.code, locale, key, message: error.message });
    }
  }
  return { keys, signatures };
}

const same = (left: Set<string>, right: Set<string>) => left.size === right.size && [...left].every((value) => right.has(value));

/** Checks the catalog files of one directory, given as `{ locale: file text }`. Returns every issue found. */
export function checkCatalogs(files: Readonly<Record<string, string>>, options: CatalogCheckOptions = {}): CatalogIssue[] {
  const issues: CatalogIssue[] = [];
  const found = Object.keys(files).sort();
  if (found.length === 0 && !options.locales?.length) {
    issues.push({ code: 'CatalogMissingLocale', message: 'No catalog files were found.' });
  }
  const lowerCase = new Set<string>();
  for (const locale of found) {
    if (!localePattern.test(locale)) issues.push({ code: 'CatalogLocale', locale, message: 'Catalog file name is not a locale tag.' });
    else if (lowerCase.has(locale.toLowerCase())) issues.push({ code: 'CatalogLocale', locale, message: 'Another catalog has the same locale in a different case.' });
    lowerCase.add(locale.toLowerCase());
  }
  for (const locale of new Set([...(options.locales ?? []), ...(options.baseLocale ? [options.baseLocale] : [])])) {
    if (!found.includes(locale)) issues.push({ code: 'CatalogMissingLocale', locale, message: 'The catalog for this locale is missing.' });
  }
  const parsed = new Map<string, ParsedCatalog>();
  for (const locale of found) {
    const catalog = parseCatalog(files[locale]!, locale, options.namespace, issues);
    if (catalog) parsed.set(locale, catalog);
  }
  const keys = new Set([...parsed.values()].flatMap((catalog) => [...catalog.keys]));
  for (const [locale, catalog] of parsed) {
    for (const key of [...keys].sort()) {
      if (!catalog.keys.has(key)) issues.push({ code: 'CatalogMissingKey', locale, key, message: 'Message is missing in this locale.' });
    }
  }
  // Placeholders are compared with the base locale only when it was parsed; a missing base is already an issue.
  const reference = options.baseLocale ?? [...(options.locales ?? []), ...found].find((locale) => parsed.has(locale));
  const base = reference ? parsed.get(reference) : undefined;
  if (!base) return issues;
  for (const [locale, { signatures }] of parsed) {
    if (locale === reference) continue;
    for (const [key, signature] of signatures) {
      const expected = base.signatures.get(key);
      if (!expected) continue;
      const selectorsAgree = signature.selectors === null || expected.selectors === null || same(signature.selectors, expected.selectors);
      if (!same(signature.inputs, expected.inputs) || !selectorsAgree) {
        issues.push({ code: 'CatalogPlaceholderMismatch', locale, key, message: `Placeholder or selector names differ from ${reference}.` });
      }
    }
  }
  return issues;
}

/** Reads every `{locale}.json` in a directory and checks them with `checkCatalogs`. */
export async function checkCatalogDirectory(directory: string, options: CatalogCheckOptions = {}): Promise<CatalogIssue[]> {
  const names = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
  const files = Object.fromEntries(await Promise.all(names.map(async (name) => [name.slice(0, -5), await readFile(join(directory, name), 'utf8')] as const)));
  return checkCatalogs(files, options);
}
