import { assert, test } from 'vitest';
import { emailCodeCharacters, groupEmailCode, normalizeEmailCode } from './email-code.ts';

test('the typed characters of a code keep only its format, upper-cased, at most six', () => {
  assert.strictEqual(emailCodeCharacters('12a 34-56 7', 'numeric'), '123456');
  assert.strictEqual(emailCodeCharacters('ab-c1\u00E923', 'alphanumeric'), 'ABC123');
  assert.strictEqual(emailCodeCharacters('\uFF11\uFF12', 'numeric'), '');
  assert.strictEqual(emailCodeCharacters('\u0131bc\uFB01123', 'alphanumeric'), 'BC123', 'a letter Unicode maps to ASCII is dropped');
});

test('a code is shown as two groups of three', () => {
  assert.deepEqual(['', '12', '123', '1234', '123456'].map(groupEmailCode), ['', '12', '123', '123 4', '123 456']);
});

test('normalizeEmailCode reads a code as Tasselli does', () => {
  assert.strictEqual(normalizeEmailCode('123 456', 'numeric'), '123456');
  assert.strictEqual(normalizeEmailCode('a.b_c-1\u00A02\t3', 'alphanumeric'), 'ABC123');
  for (const [value, format] of [['ABC123', 'numeric'], ['12345', 'numeric'], ['\u0661\u0662\u0663\u0664\u0665\u0666', 'numeric'], ['\u0131bc123', 'alphanumeric'], ['abcd\uFB01', 'alphanumeric'], ['1234\uFB00', 'alphanumeric'], ['\u017F12345', 'alphanumeric'], ['1'.repeat(33), 'alphanumeric']] as const) {
    assert.isUndefined(normalizeEmailCode(value, format), value);
  }
});
