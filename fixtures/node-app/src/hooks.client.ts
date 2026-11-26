import { captureLinkToken } from '@fabricatorsltd/tasselli-sveltekit-ui/link';

// Before the router starts: the token of an emailed link never reaches page.url.
export const init = () => captureLinkToken({ paths: ['/confirm-email', '/reset-password'] });
