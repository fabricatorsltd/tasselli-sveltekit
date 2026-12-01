import type { RequestEvent } from '@sveltejs/kit';
import { environmentConfig, type BffConfig, type EnvironmentConfigOptions } from './internal/settings.ts';

export {
  BffConfigurationError,
  type BffBackendTarget,
  defineBffConfig,
  type BffConfig,
  type BffConfigOptions,
  type BffSettings,
  type BffSettingsField,
  type BffSettingsInput,
  type BffStoreSettings,
  type EnvironmentConfigOptions,
} from './internal/settings.ts';

export interface BindingsConfigOptions extends EnvironmentConfigOptions {
  /**
   * Returns the platform bindings and secrets of a request. On Cloudflare with SvelteKit 3 that is the `env` the host
   * imports from `cloudflare:workers`: `bffConfigFromBindings({ bindings: () => env })`.
   */
  bindings: (event: Pick<RequestEvent, 'platform'>) => unknown;
}

/**
 * Reads the configuration from platform bindings and secrets (Cloudflare Workers). Workers-safe.
 * The store variables are read only with `sealedContext: true`.
 */
export function bffConfigFromBindings(options: BindingsConfigOptions): BffConfig {
  const { bindings, ...rest } = options;
  if (typeof bindings !== 'function') throw new TypeError('bindings must be a function that returns the platform bindings.');
  return environmentConfig((event) => {
    const env = bindings(event);
    return env && typeof env === 'object' ? (env as Record<string, unknown>) : undefined;
  }, rest);
}
