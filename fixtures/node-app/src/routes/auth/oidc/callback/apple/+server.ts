import { bff } from '../../../../../lib/server/bff';

// Apple's form_post: a cross-site POST from https://appleid.apple.com, admitted by csrf.trustedOrigins.
export const POST = bff.oidcCallback('apple');
