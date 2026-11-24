// Fails on characters the repository does not allow in written artifacts and, when a denylist is available, on names
// the Kit must not contain (it is product-neutral). The denylist is kept out of the repository: one regular expression
// per line in the git-ignored .text-denylist file or in the TEXT_DENYLIST variable (newline-separated; a pattern is
// case-insensitive unless it starts with (?-i)). Checks every tracked and untracked, not ignored, file.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
];
const denylistFile = resolve(root, '.text-denylist');
const denylist = (process.env.TEXT_DENYLIST || (existsSync(denylistFile) ? readFileSync(denylistFile, 'utf8') : ''))
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => (line.startsWith('(?-i)') ? new RegExp(line.slice(5)) : new RegExp(line, 'i')));

if (process.env.CI && denylist.length === 0) {
  console.error('text: no denylist configured; set the TEXT_DENYLIST repository variable.');
  process.exit(1);
}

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
    for (const pattern of denylist) if (pattern.test(line)) problems.push(`${file}:${index + 1}: matches denylist entry ${pattern}`);
  });
}

if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
} else {
  console.log(`text: ${files.length} files clean${denylist.length ? `, ${denylist.length} denylist entries` : ', no denylist configured'}`);
}
