/// <reference types="node" />
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assert, test } from 'vitest';
import { findUncataloguedText, findUncataloguedTextInSource, type TextGuardOptions } from './text.ts';

const scan = (source: string, file: string, options?: TextGuardOptions) =>
  findUncataloguedTextInSource(source, file, options).map((finding) => `${finding.line}:${finding.column} ${finding.kind} ${finding.text}`);

test('markup text and user-visible attributes are copy in any language', () => {
  const source = [
    '<p>Save changes</p>',
    '<button aria-label="Schliessen" title={open ? \'Close\' : \'Open\'}>x</button>',
    '<input placeholder="Search" class="search box" name="query" />',
    '<Field label="Email" hint="ignored prop" />',
    '<img alt="Logo" src="/logo.svg" />',
  ].join('\n');
  assert.deepEqual(scan(source, 'Page.svelte'), [
    '1:4 text Save changes',
    '2:21 attribute Schliessen',
    '2:47 attribute Close',
    '2:57 attribute Open',
    '2:65 text x',
    '3:21 attribute Search',
    '4:15 attribute Email',
    '5:11 attribute Logo',
  ]);
});

test('text around expressions reads as one sentence; catalog calls and symbols are not copy', () => {
  const source = [
    '<p>Hello {name}, welcome back</p>',
    "<p>{m['app.greeting']({ name })}</p>",
    '<span>&times; {count} / {total} - 42%</span>',
    "<p>{ready ? 'Done' : m['app.waiting']()}</p>",
    '<p>{`Total ${n}`}</p>',
  ].join('\n');
  assert.deepEqual(scan(source, 'Page.svelte'), ['1:4 text Hello , welcome back', '4:13 text Done', '5:5 text Total']);
});

test('blocks, snippets and components are walked; code elements, scripts and styles are not copy', () => {
  const source = [
    '<script lang="ts">const id = "user-id";</script>',
    '{#if a}<b>One</b>{:else if b}<i>Two</i>{:else}Three{/if}',
    '{#each items as item}<li>{item}</li>{:else}<li>Empty</li>{/each}',
    '{#snippet row()}<td>Row</td>{/snippet}',
    '<Dialog><p>Inside</p></Dialog>',
    '<code>npm run build</code><kbd>Ctrl</kbd>',
    '<style>p::after { content: "styled"; }</style>',
  ].join('\n');
  assert.deepEqual(scan(source, 'Page.svelte'), ['2:11 text One', '2:33 text Two', '2:47 text Three', '3:48 text Empty', '4:21 text Row', '5:12 text Inside']);
});

test('the allowlist removes non-copy tokens; SvelteKit placeholders are allowed by default', () => {
  const html = '<html lang="%lang%"><head>%sveltekit.head%</head><body>%sveltekit.body%<p>Fabricators</p><p>12 px</p></body></html>';
  assert.deepEqual(scan(html, 'app.html'), ['1:75 text Fabricators', '1:93 text 12 px']);
  assert.deepEqual(scan(html, 'app.html', { allow: ['Fabricators', /\bpx\b/] }), []);
});

test('escape comments silence one line', () => {
  const source = [
    '<p>Visible</p>',
    '<p>Brand name</p> <!-- kit-text-ignore -->',
    '<!-- kit-text-ignore-next-line -->',
    '<p>Also skipped</p>',
    '<p>Visible again</p>',
  ].join('\n');
  assert.deepEqual(scan(source, 'Page.svelte'), ['1:4 text Visible', '5:4 text Visible again']);
  const script = ["alert('Shown');", "alert('Hidden'); // kit-text-ignore"].join('\n');
  assert.deepEqual(scan(script, 'notify.ts'), ['1:7 sink Shown']);
  assert.deepEqual(scan('<p>See kit-text-ignore in the docs</p>', 'Docs.svelte'), ['1:4 text See kit-text-ignore in the docs'], 'only a comment silences');
  assert.deepEqual(scan('<p>Kept</p> <!-- kit-text-ignore-next-line -->\n<p>Dropped</p>', 'Page.svelte'), ['1:4 text Kept'], 'next-line does not silence its own line');
});

test('a long line is searched for an escape comment in one pass', () => {
  assert.deepEqual(scan(`alert('Shown'); // ${'/*'.repeat(200_000)}`, 'notify.ts'), ['1:7 sink Shown']);
});

test('script strings are copy when passed to a UI sink', () => {
  const source = [
    "import { error } from '@sveltejs/kit';",
    "alert('Saved');",
    "error(404, 'Page not found');",
    'error(404);',
    "throw new Error('internal invariant broken');",
    "toast.success(`Saved ${count} items`);",
    "notify(failed ? 'Failed' : m['app.ok']());",
    "const label: string = 'Plain constant';",
  ].join('\n');
  assert.deepEqual(scan(source, 'actions.ts', { sinks: ['toast.success', { callee: 'notify', arguments: [0] }] }), [
    '2:7 sink Saved',
    '3:12 sink Page not found',
    '6:15 sink Saved items',
    '7:17 sink Failed',
  ]);
});

test('expressions in the template are checked too: handlers, tags and blocks', () => {
  const source = [
    "<button onclick={() => alert('Saved')}>{m['app.save']()}</button>",
    "{@html '<b>Hello</b>'}",
    "{@render row(toast('Rendered'))}",
    "<div {@attach tooltip('Hint')}></div>",
    "{#each items as item}{@const label = toast('Each')}{label}{/each}",
  ].join('\n');
  assert.deepEqual(scan(source, 'Page.svelte', { sinks: ['toast', 'tooltip'] }), [
    '1:30 sink Saved',
    '2:8 text <b>Hello</b>',
    '3:20 sink Rendered',
    '4:23 sink Hint',
    '5:44 sink Each',
  ]);
  assert.deepEqual(scan("{#if ok}{@const t = 'Salva tutto'}{t}{/if}", 'Page.svelte', { languages: ['it'] }), ['1:21 heuristic Salva tutto']);
});

test('window., globalThis. and this. reach the same sinks', () => {
  assert.deepEqual(scan("window.alert('A'); globalThis.alert('B'); this.toast('C');", 'x.ts', { sinks: ['toast'] }), ['1:14 sink A', '1:37 sink B', '1:54 sink C']);
});

test('a script containing a literal </script> still parses, with positions unchanged', () => {
  assert.deepEqual(scan("const tag = '<script>x</script>';\nalert('After');", 'jsonld.ts'), ['2:7 sink After']);
});

test('only supported file types are scanned', () => {
  assert.throws(() => findUncataloguedTextInSource('# Title', 'notes.md'), /only \.svelte, \.html/);
});

test('script sinks are found inside .svelte files, with positions in the file', () => {
  const source = ['<script lang="ts">', '  function save() {', "    alert('Saved');", '  }', '</script>'].join('\n');
  assert.deepEqual(scan(source, 'Save.svelte'), ['3:11 sink Saved']);
});

test('the word-list heuristic flags other script strings in a listed language only', () => {
  const source = [
    "import messages from './nome.json';",
    "export const label = 'Salva le modifiche';",
    "export const remove = 'Elimina', field = 'nome', key = row.codice;",
    "export const accent = 'più';",
    "export const english = 'Save the changes';",
    "const map = { nome: 1, 'Elimina tutto': 2 }; // object keys are not copy",
    "console.log('Salva');",
  ].join('\n');
  assert.deepEqual(scan(source, 'labels.ts'), [], 'off by default');
  assert.deepEqual(scan(source, 'labels.ts', { languages: ['it'] }), [
    '2:22 heuristic Salva le modifiche',
    '3:23 heuristic Elimina',
    '4:23 heuristic più',
    '7:13 heuristic Salva',
  ]);
  assert.deepEqual(scan("export const x = 'Speichern Sie';", 'de.ts', { languages: ['de'], words: { de: ['speichern'] } }), ['1:18 heuristic Speichern Sie']);
});

test('findUncataloguedText walks directories, skipping generated code, declarations and tests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kit-text-'));
  try {
    await mkdir(join(root, 'src/lib/paraglide'), { recursive: true });
    await mkdir(join(root, 'src/routes'), { recursive: true });
    await mkdir(join(root, 'src/node_modules/x'), { recursive: true });
    await writeFile(join(root, 'src/routes/+page.svelte'), '<h1>Welcome</h1>\n');
    await writeFile(join(root, 'src/lib/paraglide/messages.js'), "alert('generated');\n");
    await writeFile(join(root, 'src/node_modules/x/index.js'), "alert('dependency');\n");
    await writeFile(join(root, 'src/lib/types.d.ts'), "declare const x: 'Text';\n");
    await writeFile(join(root, 'src/lib/save.test.ts'), "alert('test');\n");
    await writeFile(join(root, 'src/lib/save.ts'), "export const save = () => alert('Saved');\n");
    const findings = await findUncataloguedText({ root });
    assert.deepEqual(findings.map((finding) => `${finding.file}:${finding.line} ${finding.text}`), [
      `${join('src', 'lib', 'save.ts')}:1 Saved`,
      `${join('src', 'routes', '+page.svelte')}:1 Welcome`,
    ]);
    assert.deepEqual(await findUncataloguedText({ root, paths: ['src/lib/save.ts'] }).then((list) => list.length), 1, 'a single file');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a file that does not parse names the file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kit-text-'));
  try {
    await writeFile(join(root, 'Broken.svelte'), '<p>{#if}</p>\n');
    try {
      await findUncataloguedText({ root, paths: ['Broken.svelte'] });
      assert.fail('a parse error must surface');
    } catch (error) {
      assert.match(String(error), /Broken\.svelte/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
