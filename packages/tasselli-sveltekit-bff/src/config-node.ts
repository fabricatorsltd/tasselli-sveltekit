// Node-only: reads process.env. Workers products use bffConfigFromBindings from '@fabricatorsltd/tasselli-sveltekit-bff/config'.
import { environmentConfig, type BffConfig, type EnvironmentConfigOptions } from './internal/settings.ts';

declare const process: { env: Record<string, string | undefined> };

export interface NodeEnvironmentConfigOptions extends EnvironmentConfigOptions {
  /** The variables to read. Defaults to `process.env`, read on every request. */
  env?: Record<string, string | undefined>;
}

/** Reads the configuration from `process.env`. The store variables are read only with `sealedContext: true`. */
export function bffConfigFromEnv(options: NodeEnvironmentConfigOptions = {}): BffConfig {
  const { env, ...rest } = options;
  return environmentConfig(() => env ?? process.env, rest);
}
