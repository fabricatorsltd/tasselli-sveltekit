import { defineRoutes } from '@fabricatorsltd/tasselli-sveltekit-seo/policy';

// One public page, enough to exercise robots.txt. It does not model a compliant public page: the page reads the
// locale and zone from cookies, while a real public page takes them from the URL and the configuration.
export const routes = defineRoutes({ public: ['/'] });
