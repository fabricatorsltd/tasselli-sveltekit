// Node-only: reads process.env and the files that hold secrets. Workers products use bffConfigFromBindings from
// '@tasselli/bff/config'.
import { isUtf8 } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { BffConfigurationError, environmentConfig, type EnvironmentConfigOptions } from './internal/settings.ts';
import type { BffConfig } from './config.ts';
import type { BffEvent } from './event.ts';

declare const process: { env: Record<string, string | undefined> };

export interface NodeEnvironmentConfigOptions extends EnvironmentConfigOptions {
  /** The variables to read. Defaults to `process.env`, read on every request. */
  env?: Record<string, string | undefined>;
  /**
   * Lets each secret (`BFF_SECRET`, `TRACE_SECRET`, `STATE_KEY`, `STATE_KEY_PREVIOUS`) come from a file named by the same variable with the
   * suffix `_FILE`, read once, when `bffConfigFromEnv` is called. Off by default: a `_FILE` variable is not read.
   */
  secretFiles?: boolean;
}

const secretNames = ['BFF_SECRET', 'TRACE_SECRET', 'STATE_KEY', 'STATE_KEY_PREVIOUS'];

// The value of a secret file, or why it cannot be used. The reason never carries the path or the message of the cause: a
// secret set where its path belongs would be logged.
function readSecret(path: string): { value: string } | { issue: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    return { issue: `names a file that cannot be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'})` };
  }
  if (!isUtf8(bytes)) return { issue: 'names a file that is not UTF-8 text' };
  const value = bytes.toString('utf8').replace(/\r?\n$/, '');
  return value === '' ? { issue: 'names an empty file' } : { value };
}

/** Reads the configuration from `process.env`. The store variables are read only with `sealedContext: true`. */
export function bffConfigFromEnv<E extends BffEvent = BffEvent>(options: NodeEnvironmentConfigOptions = {}): BffConfig<E> {
  const { env, secretFiles, ...rest } = options;
  const source = () => env ?? process.env;
  if (!secretFiles) return environmentConfig(source, rest);
  const secrets = new Map<string, string>();
  const config = environmentConfig(source, rest, (variables, name) => secrets.get(name) ?? variables[name]);
  const issues: string[] = [];
  const variables = source();
  for (const secret of secretNames) {
    const name = (rest.envPrefix ?? 'APP_') + secret;
    const path = variables[`${name}_FILE`];
    if (!path || (secret.startsWith('STATE_KEY') && !rest.sealedContext)) continue;
    const file = variables[name] ? undefined : readSecret(path);
    if (!file) issues.push(`${name} and ${name}_FILE are both set`);
    else if ('issue' in file) issues.push(`${name}_FILE ${file.issue}`);
    else secrets.set(name, file.value);
  }
  if (!issues.length) return config;
  // Reported by every request, as any other setting's problem, and not thrown here: a build makes the configuration too.
  return () => {
    throw new BffConfigurationError(issues);
  };
}
