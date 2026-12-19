// Fails on characters the repository does not allow in written artifacts. Checks every tracked and untracked, not
// ignored, file.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter((file) => file && file !== 'package-lock.json');

const characters = [
  ['\u2014', 'em dash'],
  ['\u2013', 'en dash'],
  ['\u2011', 'non-breaking hyphen'],
  ['\u200b', 'zero-width space'],
  ['\u200c', 'zero-width non-joiner'],
  ['\u200d', 'zero-width joiner'],
  ['\u2026', 'ellipsis character'],
  ['\u201c', 'curly quote'],
  ['\u201d', 'curly quote'],
  ['\u2018', 'curly quote'],
  ['\u2019', 'curly quote'],
  ['\u200e', 'left-to-right mark'],
  ['\u200f', 'right-to-left mark'],
  ['\u061c', 'arabic letter mark'],
  ['\u202a', 'bidi embedding control'],
  ['\u202b', 'bidi embedding control'],
  ['\u202c', 'bidi embedding control'],
  ['\u202d', 'bidi override control'],
  ['\u202e', 'bidi override control'],
  ['\u2066', 'bidi isolate control'],
  ['\u2067', 'bidi isolate control'],
  ['\u2068', 'bidi isolate control'],
  ['\u2069', 'bidi isolate control'],
];

const problems = [];
for (const file of files) {
  let text;
  try {
    text = await readFile(resolve(root, file), 'utf8');
  } catch {
    continue;
  }
  text.split('\n').forEach((line, index) => {
    for (const [character, name] of characters) if (line.includes(character)) problems.push(`${file}:${index + 1}: ${name}`);
  });
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`text: ${files.length} files clean`);
}
