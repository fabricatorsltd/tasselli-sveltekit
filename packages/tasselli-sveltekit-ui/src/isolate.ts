/**
 * Wraps text from outside the page (a device, method or resource name, a host's phrase) between FIRST STRONG ISOLATE and
 * POP DIRECTIONAL ISOLATE, so its own direction and any bidi format characters in it cannot reorder the words around it
 * in a sentence, a dialog title or an accessible name. Always applied: a range test misses scripts and controls.
 */
export const isolate = (text: string) => `\u2068${text}\u2069`;
