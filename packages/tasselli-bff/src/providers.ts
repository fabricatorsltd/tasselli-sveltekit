// Identity providers: one registry feeds redirect validation, the provider ids configuration accepts, SvelteKit's
// csrf.trustedOrigins (OIDC form_post callbacks) and the CSP form-action directive.

export interface Provider {
  /** Lower-case id used in routes and configuration, for example `google`. */
  readonly id: string;
  /** Hosts the browser may be sent to for authorization, over HTTPS on the default port. */
  readonly authorizeHosts: readonly string[];
  /** A loopback origin for a local or test provider (`localProvider`); never set by `defineProvider`. */
  readonly localOrigin?: string;
}

const idPattern = /^[a-z][a-z0-9-]{0,31}$/;
const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Declares a provider. Invalid ids or hosts throw. */
export function defineProvider(provider: { id: string; authorizeHosts: readonly string[] }): Provider {
  if (!idPattern.test(provider.id)) throw new TypeError(`Provider id "${provider.id}" must be lower case letters, digits and -.`);
  if (provider.authorizeHosts.length === 0 || provider.authorizeHosts.some((host) => !hostPattern.test(host))) {
    throw new TypeError(`Provider ${provider.id} needs fully qualified, lower-case authorization hosts.`);
  }
  return Object.freeze({ id: provider.id, authorizeHosts: Object.freeze([...provider.authorizeHosts]) });
}

const loopbackOrigin = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[1-9][0-9]{0,4})?$/;

/**
 * Declares a provider for local development or tests: its authorization endpoint is on the loopback address, over
 * HTTP or HTTPS with any port, as a synthetic identity provider runs. Only this exact origin is accepted, never a
 * public host. Requires `allowLoopback: true` as an explicit opt-in; keep it out of production configuration.
 */
function isLoopbackOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string' || !loopbackOrigin.test(origin)) return false;
  const port = /:(\d+)$/.exec(origin)?.[1];
  // The exact origin as URL spells it: no path, no default port written out, nothing a comparison could miss.
  return (port === undefined || Number(port) <= 65_535) && new URL(origin).origin === origin;
}

export function localProvider(provider: { id: string; origin: string; allowLoopback: true }): Provider {
  if (!idPattern.test(provider.id)) throw new TypeError(`Provider id "${provider.id}" must be lower case letters, digits and -.`);
  if (provider.allowLoopback !== true) throw new TypeError(`Provider ${provider.id}: a loopback provider needs allowLoopback: true.`);
  if (!isLoopbackOrigin(provider.origin)) {
    throw new TypeError(`Provider ${provider.id} needs a loopback origin such as http://127.0.0.1:5556.`);
  }
  const host = new URL(provider.origin).hostname;
  return Object.freeze({ id: provider.id, authorizeHosts: Object.freeze([host]), localOrigin: new URL(provider.origin).origin });
}

export const google = (): Provider => defineProvider({ id: 'google', authorizeHosts: ['accounts.google.com'] });
export const microsoft = (): Provider => defineProvider({ id: 'microsoft', authorizeHosts: ['login.microsoftonline.com'] });
export const apple = (): Provider => defineProvider({ id: 'apple', authorizeHosts: ['appleid.apple.com'] });

export interface ProviderRegistry {
  readonly providers: readonly Provider[];
  /** Ids for `knownProviders` in the configuration. */
  readonly ids: readonly string[];
  /** `https://host` origins for `csrf.trustedOrigins` and the CSP `form-action` directive. */
  readonly origins: readonly string[];
  get(id: string): Provider | undefined;
  /**
   * Validates an authorization URL a backend returned for a provider, before the browser is sent there. Returns
   * the URL, or throws when it is not HTTPS on one of the provider's hosts, carries credentials or a port, or the
   * provider is not registered. A `localProvider` accepts only its own loopback origin.
   */
  redirect(id: string, url: string): string;
}

export function providerRegistry(providers: readonly Provider[]): ProviderRegistry {
  const byId = new Map<string, Provider>();
  for (const provider of providers) {
    if (byId.has(provider.id)) throw new TypeError(`Provider ${provider.id} is registered twice.`);
    // Any Provider-shaped object may arrive here: a local origin is trusted only as localProvider would build it.
    if (provider.localOrigin !== undefined && !isLoopbackOrigin(provider.localOrigin)) throw new TypeError(`Provider ${provider.id} has a local origin that is not a loopback origin.`);
    byId.set(provider.id, provider);
  }
  const origins = [...new Set(providers.flatMap((provider) => (provider.localOrigin ? [provider.localOrigin] : provider.authorizeHosts.map((host) => `https://${host}`))))].sort();
  return Object.freeze({
    providers: Object.freeze([...providers]),
    ids: Object.freeze([...byId.keys()]),
    origins: Object.freeze(origins),
    get: (id: string) => byId.get(id),
    redirect(id: string, value: string) {
      const provider = byId.get(id);
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        throw new Error('Unexpected provider navigation.');
      }
      if (!provider || url.username || url.password) throw new Error('Unexpected provider navigation.');
      // A local provider accepts its one loopback origin; every other provider HTTPS on a listed host, default port.
      const allowed = provider.localOrigin ? url.origin === provider.localOrigin : url.protocol === 'https:' && provider.authorizeHosts.includes(url.hostname) && !url.port;
      if (!allowed) throw new Error('Unexpected provider navigation.');
      return url.href;
    },
  });
}
