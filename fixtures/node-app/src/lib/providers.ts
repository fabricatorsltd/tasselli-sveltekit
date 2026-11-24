import { google, microsoft, providerRegistry } from '@fabricatorsltd/tasselli-sveltekit-bff/providers';

export const providers = providerRegistry([google(), microsoft()]);
