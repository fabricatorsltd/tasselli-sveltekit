// The typed form of an emailed confirmation code (Tasselli 0.30): six digits, or six characters of A-Z and 0-9, shown
// as two groups of three. Plain TypeScript, no DOM access; the BFF checks the code again before it is sent.

/** The code format of a Code-mode confirmation. */
export type EmailCodeFormat = 'numeric' | 'alphanumeric';

/** The number of characters of a code. */
export const emailCodeLength = 6;

// The separators Tasselli strips from a typed code: space, tab, no-break space, hyphen, underscore and full stop.
const separators = /[ \t\u00A0._-]/g;
// Only a-z is upper-cased, as Tasselli does: a letter that Unicode case mapping turns into ASCII (the dotless i, the long
// s, a ligature) stays what it is and is refused.
const upperAscii = (value: string) => value.replace(/[a-z]/g, (letter) => letter.toUpperCase());

/** The characters of `value` that can be part of a code of `format`, upper-cased, at most six; everything else dropped. */
export function emailCodeCharacters(value: string, format: EmailCodeFormat): string {
  const upper = upperAscii(value);
  return (format === 'numeric' ? upper.replace(/[^0-9]/g, '') : upper.replace(/[^A-Z0-9]/g, '')).slice(0, emailCodeLength);
}

/** The code as shown: the first three characters, a space, the rest. */
export function groupEmailCode(code: string): string {
  return code.length > 3 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

/**
 * A typed code as Tasselli reads it: separators stripped and a-z upper-cased, then exactly six characters of the format;
 * `undefined` for anything else, a full-width or non-Latin digit or a non-ASCII letter included.
 */
export function normalizeEmailCode(value: string, format: EmailCodeFormat): string | undefined {
  if (value.length > 32) return undefined;
  const code = upperAscii(value.replace(separators, ''));
  return (format === 'numeric' ? /^[0-9]{6}$/ : /^[A-Z0-9]{6}$/).test(code) ? code : undefined;
}
