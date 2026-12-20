/**
 * Wraps text from outside the page (a device, method or resource name, a host's phrase) between FIRST STRONG ISOLATE and
 * POP DIRECTIONAL ISOLATE, so its own direction and any bidi format characters in it cannot reorder the words around it
 * in a sentence, a dialog title or an accessible name. Always applied: a range test misses scripts and controls. The
 * embeddings, overrides and isolates of the text (U+202A to U+202E, U+2066 to U+2069) are removed first, so an early
 * POP DIRECTIONAL ISOLATE cannot close the isolate and let an override reorder what follows.
 */
export const isolate = (text: string) => `\u2068${withoutBidiControls(text)}\u2069`;

/** The text without its embeddings, overrides and isolates (U+202A to U+202E, U+2066 to U+2069), as `isolate` shows it. */
export const withoutBidiControls = (text: string) => text.replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
