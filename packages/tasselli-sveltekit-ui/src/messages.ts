import en from './messages/en.json' with { type: 'json' };
import it from './messages/it.json' with { type: 'json' };

/** The English defaults of the reserved `kit` catalog namespace, as shipped in `messages/en.json`. */
export const kitMessages = Object.freeze({ ...en }) as Readonly<typeof en>;

export type KitMessageKey = keyof typeof en;

/**
 * The Italian translation of every `kit` key, as shipped in `messages/it.json`. Pass it as the `messages` source, or
 * copy the file into the product's catalog.
 */
export const kitMessagesIt = Object.freeze({ ...(it satisfies Record<KitMessageKey, string>) }) as Readonly<Record<KitMessageKey, string>>;

/** Every key the components read. Add these to the product's `kit` catalog (see `messages/en.json`). */
export const kitMessageKeys = Object.freeze(Object.keys(kitMessages) as KitMessageKey[]);

export type MessageParams = Readonly<Record<string, string | number>>;

/**
 * Where the product's copy comes from: a table of overrides by key, or a function (for example a Paraglide message
 * lookup). A key the source does not answer, or answers with `undefined`, falls back to the English default.
 */
export type MessageSource = Partial<Readonly<Record<KitMessageKey, string>>> | ((key: KitMessageKey, params?: MessageParams) => string | undefined);

export type Translate = (key: KitMessageKey, params?: MessageParams) => string;

/** Replaces `{name}` placeholders; a placeholder without a value stays as written. `\{` and `\}` are literal braces. */
export function formatMessage(template: string, params?: MessageParams): string {
  return template.replace(/\\([{}])|\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, literal: string | undefined, name: string | undefined) => {
    if (literal) return literal;
    const value = name === undefined ? undefined : params?.[name];
    return value === undefined ? match : String(value);
  });
}

/** The source's answer for a key, or `undefined` when it has none. */
export function lookupMessage(source: MessageSource | undefined, key: KitMessageKey, params?: MessageParams): string | undefined {
  if (typeof source === 'function') return source(key, params);
  const template = source?.[key];
  return template === undefined ? undefined : formatMessage(template, params);
}

/** `read` is called on every use, so a getter or a function can change over time. Unanswered keys read the English default. */
export function createTranslate(read?: () => MessageSource | undefined): Translate {
  return (key, params) => lookupMessage(read?.(), key, params) ?? formatMessage(kitMessages[key], params);
}
