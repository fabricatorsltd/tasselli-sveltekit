// What makes an answer a file, wherever it is made: `fileResponse` writes these, and the handle knows a file by them.
export const fixedFileHeaders: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  'cross-origin-resource-policy': 'same-origin',
  'cache-control': 'private, no-store',
  'accept-ranges': 'none',
});

/** The headers of a file the handle leaves as they are. */
export const fileHeaderNames: ReadonlySet<string> = new Set([...Object.keys(fixedFileHeaders), 'content-type', 'content-disposition', 'content-length']);

export const isFileAnswer = (headers: Headers): boolean => Object.entries(fixedFileHeaders).every(([name, value]) => headers.get(name) === value);
