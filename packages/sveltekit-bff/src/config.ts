import type { RequestEvent } from '@sveltejs/kit';
import { environmentConfig, type BffConfig, type EnvironmentConfigOptions } from './internal/settings.ts';

export {
  BffConfigurationError,
  defaultContextCookie,
  defineBffConfig,
  environmentNames,
  type BffConfig,
  type BffConfigOptions,
  type BffSettings,
  type BffSettingsField,
  type BffSettingsInput,
  type BffStoreSettings,
  type EnvironmentConfigOptions,
} from './internal/settings.ts';

export interface PlatformConfigOptions extends EnvironmentConfigOptions {
  /**
   * Returns the platform bindings. Defaults to `event.platform.env`. With SvelteKit 3 on Cloudflare the adapter no
   * longer sets `event.platform`; pass the `env` the host imports from `cloudflare:workers` instead:
   * `bffConfigFromPlatform({ env: () => env })`.
   */
  env?: (event: Pick<RequestEvent, 'platform'>) => unknown;
}

/**
 * Reads the configuration from platform bindings and secrets (Cloudflare Workers). Workers-safe.
 * The store variables are read only with `sealedContext: true`.
 */
export function bffConfigFromPlatform(options: PlatformConfigOptions = {}): BffConfig {
  const { env: read = (event) => (event.platform as { env?: unknown } | undefined)?.env, ...rest } = options;
  return environmentConfig((event) => {
    const env = read(event);
    return env && typeof env === 'object' ? (env as Record<string, unknown>) : undefined;
  }, rest);
}
