// Identity providers: one registry feeds redirect validation, the provider ids configuration accepts, SvelteKit's
// csrf.trustedOrigins (OIDC form_post callbacks) and the CSP form-action directive.

export interface Provider {
  /** Lower-case id used in routes and configuration, for example `google`. */
  readonly id: string;
  /** Hosts the browser may be sent to for authorization, over HTTPS on the default port. */
  readonly authorizeHosts: readonly string[];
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
   * provider is not registered.
   */
  redirect(id: string, url: string): string;
}

export function providerRegistry(providers: readonly Provider[]): ProviderRegistry {
  const byId = new Map<string, Provider>();
  for (const provider of providers) {
    if (byId.has(provider.id)) throw new TypeError(`Provider ${provider.id} is registered twice.`);
    byId.set(provider.id, provider);
  }
  const origins = [...new Set(providers.flatMap((provider) => provider.authorizeHosts.map((host) => `https://${host}`)))].sort();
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
      if (!provider || url.protocol !== 'https:' || !provider.authorizeHosts.includes(url.hostname) || url.username || url.password || url.port) {
        throw new Error('Unexpected provider navigation.');
      }
      return url.href;
    },
  });
}
