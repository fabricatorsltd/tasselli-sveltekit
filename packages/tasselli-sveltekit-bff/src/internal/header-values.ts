// The forms of header values a caller hands to the Kit, shared by the transport, the step-up writes and the ceremony table.

/** One entity tag, strong or weak, of visible ASCII without a quote inside (RFC 9110 entity-tag), at most 200 characters. */
export const entityTag = /^(?:W\/)?"[\x21\x23-\x7e]{1,200}"$/;

/** The one tag of `If-Match`: a strong one, since that comparison never matches a weak tag (RFC 9110, 13.1.1). */
export const strongEntityTag = /^"[\x21\x23-\x7e]{1,200}"$/;
