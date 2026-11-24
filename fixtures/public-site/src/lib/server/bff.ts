import { bffConfigFromEnv } from '@fabricatorsltd/tasselli-sveltekit-bff/config/node';

export const config = bffConfigFromEnv({ envPrefix: 'FIXTURE_', defaults: { locales: ['en', 'de'], baseLocale: 'en' } });
