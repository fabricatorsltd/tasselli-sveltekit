// The forms of header values a caller hands to the Kit, shared by the transport, the step-up writes and the ceremony table.

/** An idempotency key, the page's own or the Kit's. */
export const idempotencyKeyPattern = /^[A-Za-z0-9_-]{16,128}$/;

/** One entity tag, strong or weak, of visible ASCII without a quote inside (RFC 9110 entity-tag), at most 200 characters. */
export const entityTag = /^(?:W\/)?"[\x21\x23-\x7e]{1,200}"$/;

/** The one tag of `If-Match`: a strong one, since that comparison never matches a weak tag (RFC 9110, 13.1.1). */
export const strongEntityTag = /^"[\x21\x23-\x7e]{1,200}"$/;

/** The field of a table entry whose value goes in this header of the upstream call, never in its body. */
export const headerField = (fields: Readonly<Record<string, { readonly type: string }>>, type: 'ifMatch' | 'idempotencyKey') => Object.keys(fields).find((name) => fields[name]!.type === type);
