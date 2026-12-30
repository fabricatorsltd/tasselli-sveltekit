import * as core from '@tasselli/bff/config/node';
import type { BffConfig } from './config.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/config/node';

/** Reads the configuration from `process.env`. The store variables are read only with `sealedContext: true`. */
export const bffConfigFromEnv: (options?: core.NodeEnvironmentConfigOptions) => BffConfig = core.bffConfigFromEnv;
