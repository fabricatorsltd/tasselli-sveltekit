import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/config';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/config';

/** Reads the validated settings for a request. Invalid settings throw BffConfigurationError on every call. */
export type BffConfig = core.BffConfig<RequestEvent>;

export interface BindingsConfigOptions extends core.BindingsConfigOptions<RequestEvent> {}

/**
 * Builds the `config(event)` function. `read` returns the raw settings of a request; each distinct value is
 * validated once and cached, so a source that returns the same values on every request costs one key comparison.
 */
export const defineBffConfig: (read: (event: Pick<RequestEvent, 'platform'>) => core.BffSettingsInput, options?: core.BffConfigOptions) => BffConfig = core.defineBffConfig;

/**
 * Reads the configuration from platform bindings and secrets (Cloudflare Workers). Workers-safe.
 * The store variables are read only with `sealedContext: true`.
 */
export const bffConfigFromBindings: (options: BindingsConfigOptions) => BffConfig = core.bffConfigFromBindings;
