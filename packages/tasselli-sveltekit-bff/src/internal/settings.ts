import type { RequestEvent } from '@sveltejs/kit';
import { AppError } from './app-error.ts';
import {
  presentationSettingsIssues,
  type PresentationSettings,
} from '@fabricatorsltd/tasselli-sveltekit-presentation/presentation';

/** Settings for the sealed context store; present only when the host uses `sealedContext()`. */
export interface BffStoreSettings {
  directory: string;
  key: string;
  contextCookie: string;
  singleNode: true;
}

/** Validated, frozen BFF settings for one request. */
export interface BffSettings {
  publicOrigin: string;
  backendOrigin: string;
  bffSecret: string;
  traceSecret: string | undefined;
  providers: readonly string[];
  /** Locale and zone allowlists, one stable object per distinct configuration for `presentationFor`. */
  presentation: Readonly<PresentationSettings> & { defaultTimeZone: string };
  store: Readonly<BffStoreSettings> | undefined;
}

/**
 * Raw settings as a source provides them. Values are `unknown` because a platform binding can hold anything; the
 * validator checks every type. Lists may be arrays or comma-separated strings.
 */
export interface BffSettingsInput {
  publicOrigin?: unknown;
  backendOrigin?: unknown;
  bffSecret?: unknown;
  traceSecret?: unknown;
  locales?: unknown;
  baseLocale?: unknown;
  timeZones?: unknown;
  defaultTimeZone?: unknown;
  providers?: unknown;
  stateDirectory?: unknown;
  stateKey?: unknown;
  contextCookie?: unknown;
  singleNode?: unknown;
}

export type BffSettingsField = keyof BffSettingsInput;

export interface BffConfigOptions {
  /** Require and validate the context store settings. Set by `sealedContext()`; off otherwise. */
  sealedContext?: boolean;
  /** Provider ids the host registered. When given, any other configured id is invalid instead of ignored. */
  knownProviders?: readonly string[];
  /** Values used when the source has none, for example the locales the host compiles. */
  defaults?: BffSettingsInput;
  /** How issues name each field, for example the environment variable it came from. */
  labels?: Partial<Record<BffSettingsField, string>>;
}

/** Reads the validated settings for a request. Invalid settings throw BffConfigurationError on every call. */
export type BffConfig = (event: Pick<RequestEvent, 'platform'>) => Readonly<BffSettings>;

/** Configuration that cannot be used. The host answers 503 `Bff.InvalidConfiguration` and logs `issues`. */
export class BffConfigurationError extends AppError {
  declare readonly code: 'Bff.InvalidConfiguration';
  declare readonly status: 503;
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super('Bff.InvalidConfiguration', 503);
    this.message = `Invalid BFF configuration: ${issues.join('; ')}`;
    this.name = 'BffConfigurationError';
    this.issues = issues;
  }
}

const defaultContextCookie = '__Host-app-context';

const secretLength = { min: 32, max: 4096 };
const stateKeyPattern = /^[A-Za-z0-9_-]{43}$/;
const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
// RFC 6265 token characters after the __Host- prefix.
const hostCookiePattern = /^__Host-[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const absolutePathPattern = /^(?:\/|[A-Za-z]:[\\/])/;

function list(value: unknown): string[] | undefined | null {
  if (value === undefined || value === '') return undefined;
  let items: string[];
  if (typeof value === 'string') items = value.split(',').map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) items = [...value];
  else return null;
  // A list with no entries is treated as absent, like an unset variable.
  return items.length ? items : undefined;
}

function httpsOrigin(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validate(input: BffSettingsInput, options: BffConfigOptions): BffSettings | string[] {
  const issues: string[] = [];
  const name = (field: BffSettingsField) => options.labels?.[field] ?? field;
  const value = (field: BffSettingsField) => {
    const own = input[field];
    return own === undefined || own === '' ? options.defaults?.[field] : own;
  };

  const publicOrigin = value('publicOrigin');
  const backendOrigin = value('backendOrigin');
  for (const [field, origin] of [['publicOrigin', publicOrigin], ['backendOrigin', backendOrigin]] as const) {
    if (!httpsOrigin(origin)) issues.push(`${name(field)} must be an HTTPS origin without path or credentials`);
  }
  if (httpsOrigin(publicOrigin) && publicOrigin === backendOrigin) {
    issues.push(`${name('publicOrigin')} and ${name('backendOrigin')} must differ`);
  }

  const bffSecret = value('bffSecret');
  const traceSecret = value('traceSecret');
  const secretValid = (secret: unknown) =>
    typeof secret === 'string' && secret.trim().length >= secretLength.min && secret.length <= secretLength.max;
  if (!secretValid(bffSecret)) issues.push(`${name('bffSecret')} must be ${secretLength.min} to ${secretLength.max} characters, not counting surrounding spaces`);
  if (traceSecret !== undefined) {
    if (!secretValid(traceSecret)) issues.push(`${name('traceSecret')} must be ${secretLength.min} to ${secretLength.max} characters, not counting surrounding spaces`);
    else if (traceSecret === bffSecret) issues.push(`${name('traceSecret')} must differ from ${name('bffSecret')}`);
  }

  const locales = list(value('locales'));
  const timeZones = list(value('timeZones'));
  const baseLocale = value('baseLocale');
  const defaultTimeZone = value('defaultTimeZone') ?? 'UTC';
  if (locales === null) issues.push(`${name('locales')} must be a list of strings`);
  if (timeZones === null) issues.push(`${name('timeZones')} must be a list of strings`);
  if (typeof baseLocale !== 'string') issues.push(`${name('baseLocale')} is required`);
  if (typeof defaultTimeZone !== 'string') issues.push(`${name('defaultTimeZone')} must be a string`);
  let presentation: BffSettings['presentation'] | undefined;
  if (locales !== null && timeZones !== null && typeof baseLocale === 'string' && typeof defaultTimeZone === 'string') {
    presentation = Object.freeze({
      locales: Object.freeze(locales ?? []),
      baseLocale,
      timeZones: timeZones ? Object.freeze(timeZones) : undefined,
      defaultTimeZone,
    });
    const labels: Record<string, string> = {
      locales: name('locales'),
      baseLocale: name('baseLocale'),
      timeZones: name('timeZones'),
      defaultTimeZone: name('defaultTimeZone'),
    };
    for (const issue of presentationSettingsIssues(presentation)) {
      issues.push(issue.replace(/\b(locales|baseLocale|timeZones|defaultTimeZone)\b/g, (field) => labels[field] ?? field));
    }
  }

  const providers = list(value('providers'));
  if (providers === null || providers?.some((id) => !providerPattern.test(id))) {
    issues.push(`${name('providers')} must be a list of provider ids`);
  } else if (providers && new Set(providers).size !== providers.length) {
    issues.push(`${name('providers')} contains duplicates`);
  } else if (providers && options.knownProviders && providers.some((id) => !options.knownProviders!.includes(id))) {
    issues.push(`${name('providers')} names a provider the host did not register`);
  }

  let store: BffStoreSettings | undefined;
  if (options.sealedContext) {
    const directory = value('stateDirectory');
    const key = value('stateKey');
    const contextCookie = value('contextCookie') ?? defaultContextCookie;
    if (typeof directory !== 'string' || !absolutePathPattern.test(directory)) issues.push(`${name('stateDirectory')} must be an absolute path`);
    if (typeof key !== 'string' || !stateKeyPattern.test(key)) issues.push(`${name('stateKey')} must be 32 bytes in unpadded base64url`);
    if (typeof contextCookie !== 'string' || !hostCookiePattern.test(contextCookie)) issues.push(`${name('contextCookie')} must be a valid __Host- cookie name`);
    const singleNode = value('singleNode');
    if (singleNode !== true && singleNode !== 'true') issues.push(`${name('singleNode')} must be true: the file store serves a single node`);
    if (typeof directory === 'string' && typeof key === 'string' && typeof contextCookie === 'string') {
      store = { directory, key, contextCookie, singleNode: true };
    }
  }

  if (issues.length || !presentation) return issues;
  return {
    publicOrigin: publicOrigin as string,
    backendOrigin: backendOrigin as string,
    bffSecret: bffSecret as string,
    traceSecret: traceSecret as string | undefined,
    providers: Object.freeze(providers ?? []),
    presentation,
    store: store ? Object.freeze(store) : undefined,
  };
}

const cacheSize = 8;

/**
 * Builds the `config(event)` function. `read` returns the raw settings of a request; each distinct value is
 * validated once and cached, so a source that returns the same values on every request costs one key comparison.
 */
export function defineBffConfig(read: (event: Pick<RequestEvent, 'platform'>) => BffSettingsInput, options: BffConfigOptions = {}): BffConfig {
  const cache = new Map<string, Readonly<BffSettings> | readonly string[]>();
  return (event) => {
    let input: unknown;
    let key: string;
    try {
      input = read(event);
      key = JSON.stringify(input);
    } catch {
      throw new BffConfigurationError(['the configuration source failed or returned a value that is not plain data']);
    }
    if (!input || typeof input !== 'object') throw new BffConfigurationError(['the configuration source returned no settings']);
    let verdict = cache.get(key);
    if (!verdict) {
      const result = validate(input as BffSettingsInput, options);
      verdict = Array.isArray(result) ? Object.freeze([...result]) : Object.freeze(result as BffSettings);
      if (cache.size >= cacheSize) cache.delete(cache.keys().next().value!);
      cache.set(key, verdict);
    }
    if (Array.isArray(verdict)) throw new BffConfigurationError(verdict);
    return verdict as Readonly<BffSettings>;
  };
}

/** Environment variable names after the prefix, per settings field. */
const environmentNames: Readonly<Record<BffSettingsField, string>> = Object.freeze({
  publicOrigin: 'PUBLIC_ORIGIN',
  backendOrigin: 'BACKEND_ORIGIN',
  bffSecret: 'BFF_SECRET',
  traceSecret: 'TRACE_SECRET',
  locales: 'SUPPORTED_LOCALES',
  baseLocale: 'DEFAULT_LOCALE',
  timeZones: 'SUPPORTED_TIMEZONES',
  defaultTimeZone: 'DEFAULT_TIMEZONE',
  providers: 'PROVIDERS',
  stateDirectory: 'STATE_DIRECTORY',
  stateKey: 'STATE_KEY',
  contextCookie: 'CONTEXT_COOKIE',
  singleNode: 'SINGLE_NODE',
});

const storeFields: readonly BffSettingsField[] = ['stateDirectory', 'stateKey', 'contextCookie', 'singleNode'];

export interface EnvironmentConfigOptions extends Omit<BffConfigOptions, 'labels'> {
  /** Prefix of every variable. Defaults to `APP_`. */
  envPrefix?: string;
}

const prefixPattern = /^[A-Z][A-Z0-9_]*_$/;

/** Shared by the platform and the Node adapters. */
export function environmentConfig(
  environment: (event: Pick<RequestEvent, 'platform'>) => Record<string, unknown> | undefined,
  options: EnvironmentConfigOptions,
): BffConfig {
  const { envPrefix = 'APP_', ...rest } = options;
  if (!prefixPattern.test(envPrefix)) throw new TypeError('envPrefix must be upper case and end with an underscore.');
  const fields = (Object.keys(environmentNames) as BffSettingsField[]).filter(
    (field) => rest.sealedContext || !storeFields.includes(field),
  );
  const labels = Object.fromEntries(fields.map((field) => [field, envPrefix + environmentNames[field]]));
  return defineBffConfig((event) => {
    const env = environment(event) ?? {};
    return Object.fromEntries(fields.map((field) => [field, env[envPrefix + environmentNames[field]]]));
  }, { ...rest, labels });
}

