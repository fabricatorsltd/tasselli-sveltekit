// Stands in for 'vitest' when the unit tests run inside workerd. It supports the subset the Kit tests use: test/it,
// afterEach (scoped to the file) and chai's assert.
import { assert } from 'chai';

export { assert };

const files = [];

export function beginFile(name) {
  files.push({ name, tests: [], afterEach: [] });
}

function currentFile() {
  const file = files.at(-1);
  if (!file) throw new Error('vitest shim: a test registered outside a test file');
  return file;
}

export function test(name, fn) {
  currentFile().tests.push({ name, fn });
}

export const it = test;

export function afterEach(fn) {
  currentFile().afterEach.push(fn);
}

export async function runAll() {
  const results = [];
  for (const file of files) {
    for (const { name, fn } of file.tests) {
      const result = { file: file.name, name, ok: true };
      try {
        await fn();
      } catch (error) {
        result.ok = false;
        result.error = error instanceof Error ? `${error.message}\n${error.stack ?? ''}` : String(error);
      }
      for (const hook of file.afterEach) {
        try {
          await hook();
        } catch (error) {
          result.ok = false;
          result.error = [result.error, `afterEach: ${String(error)}`].filter(Boolean).join('\n');
        }
      }
      results.push(result);
    }
  }
  return results;
}
