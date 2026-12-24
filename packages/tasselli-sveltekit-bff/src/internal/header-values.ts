/** Whether a header can carry the value on this runtime, as `Headers` itself decides (it trims the value first). */
export function headerCarries(value: string): boolean {
  try {
    new Headers([['x-value', value]]);
    return true;
  } catch {
    return false;
  }
}

/** `new Headers(init)` whose error names the header alone: the platform's quotes the value, which can be a credential. */
export function headersFrom(init: HeadersInit | undefined): Headers {
  try {
    return new Headers(init);
  } catch {
    const entries: unknown[] = Array.isArray(init) ? init : init && typeof init === 'object' ? Object.entries(init) : [];
    const refused = entries.find((entry) => Array.isArray(entry) && !headerCarries(String(entry[1]))) as [unknown] | undefined;
    const name = typeof refused?.[0] === 'string' && /^[\w-]{1,64}$/.test(refused[0]) ? `The header "${refused[0]}" has` : 'A header has a name or';
    throw new TypeError(`${name} a value that HTTP does not allow.`);
  }
}
