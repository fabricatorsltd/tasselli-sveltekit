// The forms of header values a caller hands to the Kit, shared by the transport, the step-up writes and the ceremony table.

/** An idempotency key, the page's own or the Kit's. */
export const idempotencyKeyPattern = /^[A-Za-z0-9_-]{16,128}$/;

/** One entity tag, strong or weak, of visible ASCII without a quote inside (RFC 9110 entity-tag), at most 200 characters. */
export const entityTag = /^(?:W\/)?"[\x21\x23-\x7e]{1,200}"$/;

/** The one tag of `If-Match`: a strong one, since that comparison never matches a weak tag (RFC 9110, 13.1.1). */
export const strongEntityTag = /^"[\x21\x23-\x7e]{1,200}"$/;

// One media type with its parameters, and nothing after them: a browser reads `application/pdf, text/html` as HTML.
const token = "[!#$%&'*+.^_`|~0-9A-Za-z-]+";
const quoted = '"(?:[^"\\\\]|\\\\.)*"';
const mediaType = new RegExp(`^(${token}/${token})[ \\t]*(?:;[ \\t]*(?:${token}=(?:${token}|${quoted})[ \\t]*)?)*$`);

/** The media type a `Content-Type` names, in lowercase and without its parameters; undefined for a list or anything else. */
export const mediaTypeOf = (value: string | null): string | undefined => mediaType.exec(value ?? '')?.[1]?.toLowerCase();

/** The field of a table entry whose value goes in this header of the upstream call, never in its body. */
export const headerField = (fields: Readonly<Record<string, { readonly type: string }>>, type: 'ifMatch' | 'idempotencyKey') => Object.keys(fields).find((name) => fields[name]!.type === type);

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
