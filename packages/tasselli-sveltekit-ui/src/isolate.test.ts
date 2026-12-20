// Runs in Node and in workerd: the isolate around text from outside the page.
import { assert, test } from 'vitest';
import { isolate } from './isolate.ts';

test('wraps the text in one isolate', () => {
  assert.strictEqual(isolate('Billing'), '\u2068Billing\u2069');
});

test('removes the embeddings, overrides and isolates of the text, so it cannot close the isolate early', () => {
  const shown = isolate('a\u2069\u202eb\u2066c\u202ad\u2067e\u2068f\u202cg\u202bh\u202di');
  assert.strictEqual(shown, '\u2068abcdefghi\u2069');
  assert.strictEqual(shown.indexOf('\u2069'), shown.length - 1);
});

test('keeps the marks and the text of other scripts, which stay inside the isolate', () => {
  assert.strictEqual(isolate('\u05e9\u05dc\u05d5\u05dd\u200f 1'), '\u2068\u05e9\u05dc\u05d5\u05dd\u200f 1\u2069');
});
