import type { Provider } from '../providers.ts';

/** The origins a provider's form_post may come from: its authorization hosts over HTTPS, or its loopback origin. */
export const providerOrigins = (provider: Provider): string[] => (provider.localOrigin ? [provider.localOrigin] : provider.authorizeHosts.map((host) => `https://${host}`));
