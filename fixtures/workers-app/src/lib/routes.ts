import { defineRoutes } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';

// One public page, enough to exercise robots.txt and the public response rules in workerd. `/` stays private: it reads
// the locale and the zone from cookies, which a public page never does. The complete public site is
// fixtures/public-site.
export const routes = defineRoutes({ public: ['/about'] });
