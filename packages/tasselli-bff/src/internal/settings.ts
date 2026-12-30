import type { BffEvent } from '../event.ts';
import { AppError } from './app-error.ts';
import { headerCarries } from './header-values.ts';
import {
  presentationSettingsIssues,
  type PresentationSettings,
} from '@tasselli/presentation/presentation';

/**
 * Settings for the sealed context store; present only when the host uses `sealedContext()`. `file` is the Node file
 * store on a single node; `shared` is a store every instance shares (a Durable Object store), chosen with
 * `contextStore: 'shared'`.
 */
export type BffStoreSettings = {
  key: string;
  /** The state key before the last change, set while what it sealed is still in use: it opens, and never seals. */
  previousKey?: string;
  contextCookie: string;
} & ({ kind: 'file'; directory: string; singleNode: true } | { kind: 'shared' });

/**
 * Where the transport reaches the backend: a public HTTPS origin, or a platform binding (a Workers service or VPC
 * binding) named by `backendBinding`. A binding may carry an origin, which then names the scheme and the Host the
 * binding receives; it is never resolved on the public Internet.
 */
export type BffBackendTarget = { kind: 'origin'; origin: string } | { kind: 'binding'; binding: string; origin: string | undefined };

/** Validated, frozen BFF settings for one request. */
export interface BffSettings {
  publicOrigin: string;
  backend: Readonly<BffBackendTarget>;
  /**
   * Set when every request to the backend names the public address, in `X-Forwarded-Proto` and `X-Forwarded-Host`: for a
   * backend behind a binding that speaks HTTP to it.
   */
  forwardPublicOrigin?: true;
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
  backendBinding?: unknown;
  forwardPublicOrigin?: unknown;
  bffSecret?: unknown;
  traceSecret?: unknown;
  locales?: unknown;
  baseLocale?: unknown;
  timeZones?: unknown;
  defaultTimeZone?: unknown;
  providers?: unknown;
  stateDirectory?: unknown;
  stateKey?: unknown;
  stateKeyPrevious?: unknown;
  contextCookie?: unknown;
  singleNode?: unknown;
}

export type BffSettingsField = keyof BffSettingsInput;

export interface BffConfigOptions {
  /** Require and validate the context store settings. Set by `sealedContext()`; off otherwise. */
  sealedContext?: boolean;
  /**
   * Which context store the host runs, with `sealedContext`. `file` (the default) requires `stateDirectory` and
   * `singleNode`; `shared` reads neither, for a store every instance shares, and the context layer then refuses a
   * single-node store.
   */
  contextStore?: 'file' | 'shared';
  /** Provider ids the host registered. When given, any other configured id is invalid instead of ignored. */
  knownProviders?: readonly string[];
  /** Values used when the source has none, for example the locales the host compiles. */
  defaults?: BffSettingsInput;
  /** How issues name each field, for example the environment variable it came from. */
  labels?: Partial<Record<BffSettingsField, string>>;
}

/** Reads the validated settings for a request. Invalid settings throw BffConfigurationError on every call. */
export type BffConfig<E extends BffEvent = BffEvent> = (event: Pick<E, 'platform'>) => Readonly<BffSettings>;

const configurationErrorMark = Symbol.for('tasselli.bff.BffConfigurationError');

/** Configuration that cannot be used. The host answers 503 `Bff.InvalidConfiguration` and logs `issues`. */
export class BffConfigurationError extends AppError {
  declare readonly code: 'Bff.InvalidConfiguration';
  declare readonly status: 503;
  readonly issues: readonly string[];

  static {
    Object.defineProperty(this.prototype, configurationErrorMark, { value: true });
  }

  constructor(issues: readonly string[]) {
    super('Bff.InvalidConfiguration', 503);
    this.message = `Invalid BFF configuration: ${issues.join('; ')}`;
    this.name = 'BffConfigurationError';
    this.issues = issues;
  }
}

/** Whether `error` is a BffConfigurationError of this copy of the package or of another one in the process. */
export function isConfigurationError(error: unknown): error is BffConfigurationError {
  return typeof error === 'object' && error !== null && configurationErrorMark in error;
}

const defaultContextCookie = '__Host-app-context';

const secretLength = { min: 32, max: 4096 };
// A random secret of 32 characters never has so few different ones, not even one made of digits alone.
const fewestCharacters = 5;
const weak = (secret: string) => new Set(secret.trim()).size < fewestCharacters;
const weakText = `must be random: it has fewer than ${fewestCharacters} different characters`;
const stateKeyPattern = /^[A-Za-z0-9_-]{43}$/;
const providerPattern = /^[a-z][a-z0-9-]{0,31}$/;
// RFC 6265 token characters after the __Host- prefix.
const hostCookiePattern = /^__Host-[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const absolutePathPattern = /^(?:\/|[A-Za-z]:[\\/])/;
const bindingPattern = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

function list(value: unknown): string[] | undefined | null {
  if (value === undefined || value === '') return undefined;
  let items: string[];
  if (typeof value === 'string') items = value.split(',').map((item) => item.trim()).filter(Boolean);
  else if (Array.isArray(value) && value.every((item) => typeof item === 'string')) items = [...value];
  else return null;
  // A list with no entries is treated as absent, like an unset variable.
  return items.length ? items : undefined;
}

function httpsOrigin(value: unknown, schemes: readonly string[] = ['https:']): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return schemes.includes(url.protocol) && url.origin === value && !url.username && !url.password;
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
  const backendBinding = value('backendBinding');
  if (!httpsOrigin(publicOrigin)) issues.push(`${name('publicOrigin')} must be an HTTPS origin without path or credentials`);
  let backend: BffBackendTarget | undefined;
  if (backendBinding === undefined) {
    // Without a binding the backend is reached on the network: an HTTPS origin is required.
    if (!httpsOrigin(backendOrigin)) issues.push(`${name('backendOrigin')} must be an HTTPS origin without path or credentials, or ${name('backendBinding')} must name a binding`);
    else backend = { kind: 'origin', origin: backendOrigin as string };
  } else if (typeof backendBinding !== 'string' || !bindingPattern.test(backendBinding)) {
    issues.push(`${name('backendBinding')} must be a binding name: a letter or _, then up to 63 letters, digits or _`);
  } else if (backendOrigin !== undefined && !httpsOrigin(backendOrigin, ['https:', 'http:'])) {
    // Through a binding the origin only names the scheme and Host the binding receives, so http is allowed there.
    issues.push(`${name('backendOrigin')} must be an HTTP or HTTPS origin without path or credentials when ${name('backendBinding')} is set`);
  } else {
    backend = { kind: 'binding', binding: backendBinding, origin: backendOrigin as string | undefined };
  }
  if (httpsOrigin(publicOrigin) && publicOrigin === backendOrigin) {
    issues.push(`${name('publicOrigin')} and ${name('backendOrigin')} must differ`);
  }
  const forward = value('forwardPublicOrigin');
  const forwards = forward === true || forward === 'true';
  if (!forwards && forward !== undefined && forward !== false && forward !== 'false') issues.push(`${name('forwardPublicOrigin')} must be true or false`);
  // Reached on the network, the backend has an HTTPS address of its own.
  else if (forwards && backendBinding === undefined) issues.push(`${name('forwardPublicOrigin')} needs ${name('backendBinding')}`);

  const bffSecret = value('bffSecret');
  const traceSecret = value('traceSecret');
  const secretValid = (secret: unknown) =>
    typeof secret === 'string' && secret.trim().length >= secretLength.min && secret.length <= secretLength.max;
  const notCarried = 'must be text a request header can carry: no line break or null character inside, plain ASCII is safest';
  if (!secretValid(bffSecret)) issues.push(`${name('bffSecret')} must be ${secretLength.min} to ${secretLength.max} characters, not counting surrounding spaces`);
  else if (!headerCarries(bffSecret as string)) issues.push(`${name('bffSecret')} ${notCarried}`);
  else if (weak(bffSecret as string)) issues.push(`${name('bffSecret')} ${weakText}`);
  if (traceSecret !== undefined) {
    if (!secretValid(traceSecret)) issues.push(`${name('traceSecret')} must be ${secretLength.min} to ${secretLength.max} characters, not counting surrounding spaces`);
    else if (!headerCarries(traceSecret as string)) issues.push(`${name('traceSecret')} ${notCarried}`);
    else if (weak(traceSecret as string)) issues.push(`${name('traceSecret')} ${weakText}`);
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
    const key = value('stateKey');
    const previous = value('stateKeyPrevious');
    const contextCookie = value('contextCookie') ?? defaultContextCookie;
    if (typeof key !== 'string' || !stateKeyPattern.test(key)) issues.push(`${name('stateKey')} must be 32 bytes in unpadded base64url`);
    else if (weak(key)) issues.push(`${name('stateKey')} ${weakText}`);
    else {
      // The backend receives the other two with every request.
      for (const [field, secret] of [['bffSecret', bffSecret], ['traceSecret', traceSecret]] as const) {
        if (typeof secret === 'string' && secret.trim() === key) issues.push(`${name('stateKey')} must differ from ${name(field)}`);
      }
    }
    // Only its form: a key refused by the checks above can still be the one to move away from.
    if (previous !== undefined && (typeof previous !== 'string' || !stateKeyPattern.test(previous))) issues.push(`${name('stateKeyPrevious')} must be 32 bytes in unpadded base64url`);
    const previousKey = typeof previous === 'string' && previous !== key ? { previousKey: previous } : {};
    if (typeof contextCookie !== 'string' || !hostCookiePattern.test(contextCookie)) issues.push(`${name('contextCookie')} must be a valid __Host- cookie name`);
    if (options.contextStore === 'shared') {
      if (typeof key === 'string' && typeof contextCookie === 'string') store = { kind: 'shared', key, ...previousKey, contextCookie };
    } else {
      const directory = value('stateDirectory');
      if (typeof directory !== 'string' || !absolutePathPattern.test(directory)) issues.push(`${name('stateDirectory')} must be an absolute path`);
      const singleNode = value('singleNode');
      if (singleNode !== true && singleNode !== 'true') issues.push(`${name('singleNode')} must be true: the file store serves a single node`);
      if (typeof directory === 'string' && typeof key === 'string' && typeof contextCookie === 'string') {
        store = { kind: 'file', directory, key, ...previousKey, contextCookie, singleNode: true };
      }
    }
  }

  if (issues.length || !presentation || !backend) return issues;
  return {
    publicOrigin: publicOrigin as string,
    backend: Object.freeze(backend),
    ...(forwards ? { forwardPublicOrigin: true as const } : {}),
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
export function defineBffConfig<E extends BffEvent = BffEvent>(read: (event: Pick<E, 'platform'>) => BffSettingsInput, options: BffConfigOptions = {}): BffConfig<E> {
  if (options.contextStore !== undefined && (!options.sealedContext || !['file', 'shared'].includes(options.contextStore))) {
    throw new TypeError("contextStore is 'file' or 'shared' and needs sealedContext: true.");
  }
  const cache = new Map<string, Readonly<BffSettings> | readonly string[]>();
  let told = false;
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
      // Nothing ends it but the host, so each start says that it is still there.
      if (!told && !Array.isArray(verdict) && (verdict as BffSettings).store?.previousKey !== undefined) {
        told = true;
        console.warn(`[config] ${options.labels?.stateKeyPrevious ?? 'stateKeyPrevious'} is set: that key goes on opening contexts and admitting pages until it is unset. Unset it once the lifetime of a context (30 days by default) has passed since the last instance took the new key.`);
      }
    }
    if (Array.isArray(verdict)) throw new BffConfigurationError(verdict);
    return verdict as Readonly<BffSettings>;
  };
}

/** Environment variable names after the prefix, per settings field. */
const environmentNames: Readonly<Record<BffSettingsField, string>> = Object.freeze({
  publicOrigin: 'PUBLIC_ORIGIN',
  backendOrigin: 'BACKEND_ORIGIN',
  backendBinding: 'BACKEND_BINDING',
  forwardPublicOrigin: 'FORWARD_PUBLIC_ORIGIN',
  bffSecret: 'BFF_SECRET',
  traceSecret: 'TRACE_SECRET',
  locales: 'SUPPORTED_LOCALES',
  baseLocale: 'DEFAULT_LOCALE',
  timeZones: 'SUPPORTED_TIMEZONES',
  defaultTimeZone: 'DEFAULT_TIMEZONE',
  providers: 'PROVIDERS',
  stateDirectory: 'STATE_DIRECTORY',
  stateKey: 'STATE_KEY',
  stateKeyPrevious: 'STATE_KEY_PREVIOUS',
  contextCookie: 'CONTEXT_COOKIE',
  singleNode: 'SINGLE_NODE',
});

const storeFields: readonly BffSettingsField[] = ['stateDirectory', 'stateKey', 'stateKeyPrevious', 'contextCookie', 'singleNode'];
const fileStoreFields: readonly BffSettingsField[] = ['stateDirectory', 'singleNode'];

export interface EnvironmentConfigOptions extends Omit<BffConfigOptions, 'labels'> {
  /** Prefix of every variable. Defaults to `APP_`. */
  envPrefix?: string;
}

const prefixPattern = /^[A-Z][A-Z0-9_]*_$/;

/** Shared by the platform and the Node adapters. `variable` reads one variable; on Node a secret can come from a file. */
export function environmentConfig<E extends BffEvent = BffEvent>(
  environment: (event: Pick<E, 'platform'>) => Record<string, unknown> | undefined,
  options: EnvironmentConfigOptions,
  variable: (env: Record<string, unknown>, name: string) => unknown = (env, name) => env[name],
): BffConfig<E> {
  const { envPrefix = 'APP_', ...rest } = options;
  if (!prefixPattern.test(envPrefix)) throw new TypeError('envPrefix must be upper case and end with an underscore.');
  const fields = (Object.keys(environmentNames) as BffSettingsField[]).filter(
    (field) => (rest.sealedContext || !storeFields.includes(field)) && !(rest.contextStore === 'shared' && fileStoreFields.includes(field)),
  );
  const labels = Object.fromEntries(fields.map((field) => [field, envPrefix + environmentNames[field]]));
  return defineBffConfig((event) => {
    const env = environment(event) ?? {};
    return Object.fromEntries(fields.map((field) => [field, variable(env, envPrefix + environmentNames[field])]));
  }, { ...rest, labels });
}

