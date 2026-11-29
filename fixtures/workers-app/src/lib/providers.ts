import { google, microsoft, providerRegistry } from '@tasselli/sveltekit-bff/providers';

export const providers = providerRegistry([google(), microsoft()]);
