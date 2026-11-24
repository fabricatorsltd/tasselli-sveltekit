import type { Plugin } from 'vite';

export interface RequireMessagesOptions {
  /** Matches the compiled messages module in the bundler warning. Defaults to Paraglide's `paraglide/.../messages`. */
  messages?: RegExp;
}

/**
 * Fails the build when code references a message the compiled catalogs do not export. Rolldown only warns about an
 * import that resolves to nothing (`IMPORT_IS_UNDEFINED`), and the call would throw at runtime.
 */
export function requireMessages(options: RequireMessagesOptions = {}): Plugin {
  const messages = options.messages ?? /paraglide\/[^'"]*messages/;
  return {
    name: 'kit-require-messages',
    onLog(_level, log) {
      if (log.code === 'IMPORT_IS_UNDEFINED' && messages.test(log.message)) this.error(log.message);
    },
  };
}
