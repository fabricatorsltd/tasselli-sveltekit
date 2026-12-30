import type { RequestEvent } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import * as core from '@tasselli/bff/honeypot';

// The SvelteKit handle over the honeypot of the core, whose function is not exported here.
export { defaultHoneypotPaths, honeypotSource } from '@tasselli/bff/honeypot';

export interface HoneypotOptions extends core.HoneypotOptions<RequestEvent> {}

/**
 * A handle that records hits on decoy paths and forwards each to the Tasselli host's honeypot middleware with the
 * real client address. Compose it after `createHandle`: `sequence(createHandle(...), createHoneypotHandle(...))`.
 * Invalid paths or limits throw at creation.
 */
export function createHoneypotHandle(options: HoneypotOptions): Handle {
  const hit = core.createHoneypot<RequestEvent>(options);
  return async ({ event, resolve }) => {
    const entry = hit(event);
    return entry !== undefined && options.answer ? options.answer(event, entry) : resolve(event);
  };
}
