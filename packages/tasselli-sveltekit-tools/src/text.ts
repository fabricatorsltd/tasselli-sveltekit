import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';
import { parse } from 'svelte/compiler';

// "No user-visible text outside the catalogs", in any language. Markup text and user-visible attributes in .svelte
// and .html files, and string literals passed to known UI sinks in scripts, are copy unless allowlisted; optional
// word lists add a heuristic for other script strings. Files are parsed with the Svelte compiler, so markup, script
// and comments are told apart without regular expressions over the source.

export type FindingKind = 'text' | 'attribute' | 'sink' | 'heuristic';

export interface Finding {
  /** Path relative to `root`. */
  file: string;
  line: number;
  column: number;
  kind: FindingKind;
  /** The text found, shortened to 80 characters. */
  text: string;
}

/** A call whose arguments are shown to people: `'toast'` checks argument 0; `{ callee, arguments }` names others. */
export type Sink = string | { callee: string; arguments: readonly number[] };

export interface TextGuardOptions {
  /** Base for relative paths and for the default `paths`. Defaults to the working directory. */
  root?: string;
  /** Files or directories to scan. Defaults to `['src']`. */
  paths?: readonly string[];
  /** File extensions to scan. Defaults to `.svelte`, `.html`, `.ts`, `.js`. */
  extensions?: readonly string[];
  /** Directory names never entered. Defaults to node_modules, .svelte-kit, build, dist, paraglide, generated. */
  ignoreDirectories?: readonly string[];
  /** Attributes whose literal values are copy. Defaults to `textGuardDefaults.attributes`. */
  attributes?: readonly string[];
  /** Elements whose text is not copy. Defaults to code, kbd, pre, samp, script, style. */
  skipElements?: readonly string[];
  /** UI sinks, added to `textGuardDefaults.sinks` (alert, confirm, prompt and SvelteKit's `error(status, message)`). */
  sinks?: readonly Sink[];
  /** Non-copy tokens: a string is exact, a RegExp matches part of the text. Matches are removed before the check. */
  allow?: readonly (string | RegExp)[];
  /** Word lists for the script-string heuristic, by language. Built-in: `it`. Off when empty. */
  languages?: readonly string[];
  /** Extra word lists, by language, merged with the built-in ones for the languages listed in `languages`. */
  words?: Readonly<Record<string, readonly string[]>>;
}

export const textGuardDefaults = Object.freeze({
  extensions: Object.freeze(['.svelte', '.html', '.ts', '.js']),
  ignoreDirectories: Object.freeze(['node_modules', '.svelte-kit', 'build', 'dist', 'paraglide', 'generated']),
  attributes: Object.freeze([
    'title',
    'placeholder',
    'alt',
    'label',
    'aria-label',
    'aria-description',
    'aria-placeholder',
    'aria-roledescription',
    'aria-valuetext',
  ]),
  skipElements: Object.freeze(['code', 'kbd', 'pre', 'samp', 'script', 'style']),
  sinks: Object.freeze<Sink[]>(['alert', 'confirm', 'prompt', { callee: 'error', arguments: [1] }]),
  // SvelteKit template placeholders such as %sveltekit.body% and %lang%.
  allow: Object.freeze<(string | RegExp)[]>([/%[\w.-]+%/]),
});

/** Built-in word lists for the heuristic, with the letters that mark the language on their own. */
export const wordLists: Readonly<Record<string, { words: readonly string[]; letters: RegExp }>> = Object.freeze({
  it: {
    letters: /[àèéìòùÀÈÉÌÒÙ\u2019]/,
    words: Object.freeze([
      'non', 'il', 'lo', 'la', 'gli', 'le', 'di', 'del', 'della', 'delle', 'dei', 'per', 'con', 'che', 'una', 'uno',
      'sono', 'questo', 'questa', 'nessun', 'nessuna', 'nessuno', 'persona', 'persone', 'accesso', 'riprova', 'salva',
      'annulla', 'caricamento', 'errore', 'utente', 'utenti', 'impostazioni', 'chiudi', 'cerca', 'torna', 'sessione',
      'verifica', 'codice', 'nome', 'cognome', 'attivo', 'modifica', 'lingua', 'apri', 'scegli', 'conferma', 'elimina',
      'rimuovi', 'aggiungi', 'applica', 'pagina', 'invia', 'indietro', 'avanti', 'esci', 'accedi', 'continua', 'copia',
      'copiato', 'attendi', 'salvato', 'salvataggio', 'annullato', 'eliminato', 'nuovo', 'nuova', 'tutti', 'tutte',
      'oppure', 'ancora', 'benvenuto', 'benvenuta',
    ]),
  },
});

// The escape markers count only inside a comment (//, /* or <!--), never in copy that happens to name them.
const ignoreLine = /\bkit-text-ignore(?!-next-line)\b/;
const ignoreNextLine = /\bkit-text-ignore-next-line\b/;
const commentStart = /\/\/|\/\*|<!--/;
const inComment = (line: string, mark: RegExp) => {
  const at = line.search(commentStart);
  return at !== -1 && mark.test(line.slice(at));
};
const markupFile = /\.(?:svelte|html)$/;
const scriptFile = /\.(?:[cm]?[jt]s)$/;
// Svelte template nodes; anything else reached from the template is an ESTree expression.
const templateNode = /^(?:Fragment|Text|Comment|Root)$|Tag$|Element$|Block$|Directive$|Attribute$|^Svelte|^Component$/;
const letter = /\p{L}/u;
const tsWrapper = '<script lang="ts">';

interface Resolved {
  attributes: Set<string>;
  skipElements: Set<string>;
  sinks: Map<string, readonly number[]>;
  allow: readonly (string | RegExp)[];
  heuristic: { words: RegExp; letters: RegExp[] } | undefined;
}

function resolveOptions(options: TextGuardOptions): Resolved {
  const sinks = new Map<string, readonly number[]>();
  for (const sink of [...textGuardDefaults.sinks, ...(options.sinks ?? [])]) {
    if (typeof sink === 'string') sinks.set(sink, [0]);
    else sinks.set(sink.callee, sink.arguments);
  }
  const languages = options.languages ?? [];
  let heuristic: Resolved['heuristic'];
  const words = languages.flatMap((language) => [...(wordLists[language]?.words ?? []), ...(options.words?.[language] ?? [])]);
  if (words.length) {
    const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    heuristic = {
      words: new RegExp(`(^|[^\\p{L}])(${escaped.join('|')})(?=$|[^\\p{L}])`, 'iu'),
      letters: languages.flatMap((language) => (wordLists[language] ? [wordLists[language].letters] : [])),
    };
  }
  return {
    attributes: new Set(options.attributes ?? textGuardDefaults.attributes),
    skipElements: new Set(options.skipElements ?? textGuardDefaults.skipElements),
    sinks,
    allow: [...textGuardDefaults.allow, ...(options.allow ?? [])],
    heuristic,
  };
}

/** The text left once allowlisted tokens are removed, or undefined when nothing that reads as copy remains. */
function copyOf(text: string, allow: Resolved['allow']): string | undefined {
  let rest = text.replace(/\s+/g, ' ').trim();
  for (const token of allow) {
    if (typeof token === 'string') {
      if (rest === token) return undefined;
    } else {
      rest = rest.replace(new RegExp(token.source, token.flags.includes('g') ? token.flags : `${token.flags}g`), ' ').trim();
    }
  }
  return letter.test(rest) ? rest : undefined;
}

// Identifiers, paths, URLs, selectors and similar tokens: never copy for the heuristic.
function codeLike(text: string): boolean {
  const value = text.trim();
  return (!/\s/.test(value) && /^[\w.:/#@%$?&=+-]*$/.test(value) && !/^\p{Lu}/u.test(value)) || /^(?:https?:|\/|\.\/|#)/.test(value);
}

function looksLikeLanguage(text: string, heuristic: NonNullable<Resolved['heuristic']>): boolean {
  if (codeLike(text) && !heuristic.letters.some((letters) => letters.test(text))) return false;
  if (heuristic.letters.some((letters) => letters.test(text))) return true;
  const single = /^[\p{L}']+[.!?:]?$/u.test(text.trim());
  return heuristic.words.test(text) && (!single || /^\p{Lu}/u.test(text.trim()));
}

type Node = { type: string; start: number; end: number; [key: string]: unknown };

const isNode = (value: unknown): value is Node =>
  typeof value === 'object' && value !== null && typeof (value as Node).type === 'string';

/** String values an expression renders: a literal, a template, or the branches of a conditional or fallback. */
function renderedStrings(expression: unknown): { text: string; at: number }[] {
  if (!isNode(expression)) return [];
  switch (expression.type) {
    case 'Literal':
      return typeof expression.value === 'string' ? [{ text: expression.value, at: expression.start }] : [];
    case 'TemplateLiteral': {
      const quasis = (expression.quasis as { value: { cooked: string | null } }[]).map((quasi) => quasi.value.cooked ?? '');
      return [{ text: quasis.join(' '), at: expression.start }];
    }
    case 'ConditionalExpression':
      return [...renderedStrings(expression.consequent), ...renderedStrings(expression.alternate)];
    case 'LogicalExpression':
      return [...renderedStrings(expression.left), ...renderedStrings(expression.right)];
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return renderedStrings(expression.expression);
    default:
      return [];
  }
}

function calleePath(callee: unknown): string | undefined {
  if (!isNode(callee)) return undefined;
  if (callee.type === 'Identifier') return callee.name as string;
  // window.alert, globalThis.alert and this.toast match the sinks alert and toast.
  if (
    callee.type === 'MemberExpression' && !callee.computed && isNode(callee.object) &&
    (callee.object.type === 'ThisExpression' || (callee.object.type === 'Identifier' && ['window', 'globalThis', 'self'].includes(callee.object.name as string)))
  ) {
    return calleePath(callee.property);
  }
  if (callee.type === 'MemberExpression' && !callee.computed && isNode(callee.property) && callee.property.type === 'Identifier') {
    const object = calleePath(callee.object);
    return object && `${object}.${callee.property.name as string}`;
  }
  return undefined;
}

interface Hit {
  at: number;
  kind: FindingKind;
  text: string;
}

function scanScript(program: unknown, options: Resolved, hits: Hit[]): void {
  const sinkArguments = new Set<Node>();
  const visit = (node: unknown, parentKey?: string, parent?: Node): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, parentKey, parent);
      return;
    }
    if (!isNode(node)) return;
    if (node.type.startsWith('TS') && !['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'].includes(node.type)) return;
    if ((node.type === 'CallExpression' || node.type === 'NewExpression') && Array.isArray(node.arguments)) {
      const indexes = options.sinks.get(calleePath(node.callee) ?? '');
      for (const index of indexes ?? []) {
        const argument = (node.arguments as unknown[])[index];
        for (const { text, at } of renderedStrings(argument)) {
          const copy = copyOf(text, options.allow);
          if (copy) hits.push({ at, kind: 'sink', text: copy });
        }
        if (isNode(argument)) sinkArguments.add(argument);
      }
    }
    if (options.heuristic && !sinkArguments.has(node)) {
      const skip =
        (parentKey === 'source' && parent && /Import|Export/.test(parent.type)) ||
        (parentKey === 'key' && parent?.type === 'Property' && !parent.computed) ||
        parent?.type === 'ExpressionStatement';
      if (!skip && (node.type === 'Literal' || node.type === 'TemplateLiteral')) {
        for (const { text, at } of renderedStrings(node)) {
          const copy = copyOf(text, options.allow);
          if (copy && looksLikeLanguage(copy, options.heuristic)) hits.push({ at, kind: 'heuristic', text: copy });
        }
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'loc' || key === 'parent' || key === 'metadata') continue;
      if (typeof value === 'object' && value !== null) visit(value, key, node);
    }
  };
  visit(program);
}

function scanMarkup(fragment: unknown, options: Resolved, hits: Hit[]): void {
  const visitFragment = (nodes: Node[]) => {
    // Adjacent text and expression tags read as one sentence: "Hello {name}, welcome".
    let run: { at: number; parts: string[] } | undefined;
    const flush = () => {
      if (!run) return;
      const copy = copyOf(run.parts.join(' '), options.allow);
      if (copy) hits.push({ at: run.at, kind: 'text', text: copy });
      run = undefined;
    };
    for (const node of nodes) {
      if (node.type === 'Text') {
        if (/\S/.test(node.data as string)) {
          run ??= { at: node.start + Math.max(0, (node.raw as string).search(/\S/)), parts: [] };
          run.parts.push(node.data as string);
        }
        continue;
      }
      if (node.type === 'ExpressionTag' || node.type === 'HtmlTag') {
        for (const { text, at } of renderedStrings(node.expression)) {
          const copy = copyOf(text, options.allow);
          if (copy) hits.push({ at, kind: 'text', text: copy });
        }
        if (run) run.parts.push(' ');
        continue;
      }
      flush();
      visitNode(node);
    }
    flush();
  };
  const visitNode = (node: Node) => {
    if (Array.isArray(node.attributes)) {
      for (const attribute of node.attributes as Node[]) {
        if (attribute.type !== 'Attribute' || !options.attributes.has(attribute.name as string)) continue;
        const values = Array.isArray(attribute.value) ? (attribute.value as Node[]) : isNode(attribute.value) ? [attribute.value] : [];
        const literal = values.filter((value) => value.type === 'Text').map((value) => value.data as string).join(' ');
        const copy = copyOf(literal, options.allow);
        if (copy) hits.push({ at: values[0]!.start, kind: 'attribute', text: copy });
        for (const value of values) {
          if (value.type !== 'ExpressionTag') continue;
          for (const { text, at } of renderedStrings(value.expression)) {
            const expressionCopy = copyOf(text, options.allow);
            if (expressionCopy) hits.push({ at, kind: 'attribute', text: expressionCopy });
          }
        }
      }
    }
    if (typeof node.name === 'string' && options.skipElements.has(node.name)) return;
    for (const [key, value] of Object.entries(node)) {
      if (['attributes', 'expression', 'test', 'metadata', 'parent', 'loc', 'name_loc'].includes(key)) continue;
      if (isNode(value) && value.type === 'Fragment') visitFragment(value.nodes as Node[]);
    }
  };
  if (isNode(fragment)) visitFragment(fragment.nodes as Node[]);
}

/** Runs the script checks (sinks, heuristic) over every expression in the template: handlers, tags and blocks. */
function scanTemplateExpressions(node: unknown, options: Resolved, hits: Hit[]): void {
  if (Array.isArray(node)) {
    for (const item of node) scanTemplateExpressions(item, options, hits);
    return;
  }
  if (!isNode(node)) return;
  if (!templateNode.test(node.type)) {
    scanScript(node, options, hits);
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'metadata' || key === 'parent' || key === 'loc' || key === 'name_loc') continue;
    if (typeof value === 'object' && value !== null) scanTemplateExpressions(value, options, hits);
  }
}

/** Findings in one file's source. `file` decides the parser: .svelte and .html as markup, anything else as script. */
export function findUncataloguedTextInSource(source: string, file: string, options: TextGuardOptions = {}): Finding[] {
  const resolved = resolveOptions(options);
  const markup = markupFile.test(file);
  if (!markup && !scriptFile.test(file)) throw new Error('only .svelte, .html and JavaScript or TypeScript files can be scanned');
  const offset = markup ? 0 : tsWrapper.length;
  // A script is parsed inside a <script> element; a literal </script in it is masked with a same-length token.
  const text = markup ? source : `${tsWrapper}${source.replace(/<\/script/gi, '<_script')}</script>`;
  const ast = parse(text, { modern: true }) as unknown as { fragment: unknown; instance: { content: unknown } | null; module: { content: unknown } | null };
  const hits: Hit[] = [];
  if (markup) {
    scanMarkup(ast.fragment, resolved, hits);
    scanTemplateExpressions(ast.fragment, resolved, hits);
  }
  for (const script of [ast.module, ast.instance]) if (script) scanScript(script.content, resolved, hits);

  const lines = source.split('\n');
  const starts: number[] = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1);
  const seen = new Set<string>();
  const findings: Finding[] = [];
  for (const hit of hits.sort((left, right) => left.at - right.at)) {
    const at = hit.at - offset;
    let line = 0;
    while (starts[line + 1]! <= at) line++;
    const own = lines[line] ?? '';
    const previous = lines[line - 1] ?? '';
    if (inComment(own, ignoreLine) || inComment(previous, ignoreNextLine)) continue;
    const key = `${at}:${hit.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    findings.push({ file, line: line + 1, column: at - starts[line]! + 1, kind: hit.kind, text: hit.text.slice(0, 80) });
  }
  return findings;
}

async function* walk(directory: string, extensions: Set<string>, ignore: Set<string>): AsyncGenerator<string> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!ignore.has(entry.name) && !entry.name.startsWith('.')) yield* walk(path, extensions, ignore);
    } else if (extensions.has(extname(entry.name)) && !entry.name.endsWith('.d.ts') && !/\.(test|spec)\.[jt]s$/.test(entry.name)) {
      yield path;
    }
  }
}

/** Scans files and directories for user-visible text outside the message catalogs. */
export async function findUncataloguedText(options: TextGuardOptions = {}): Promise<Finding[]> {
  const root = resolve(options.root ?? process.cwd());
  const extensions = new Set(options.extensions ?? textGuardDefaults.extensions);
  const ignore = new Set(options.ignoreDirectories ?? textGuardDefaults.ignoreDirectories);
  const findings: Finding[] = [];
  for (const path of options.paths ?? ['src']) {
    const start = resolve(root, path);
    const files: string[] = [];
    if ((await stat(start)).isDirectory()) for await (const file of walk(start, extensions, ignore)) files.push(file);
    else files.push(start);
    for (const file of files.sort()) {
      const name = relative(root, file);
      try {
        findings.push(...findUncataloguedTextInSource(await readFile(file, 'utf8'), name, options));
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    }
  }
  return findings;
}
