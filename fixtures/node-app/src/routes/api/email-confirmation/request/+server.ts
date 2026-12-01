import { emailConfirmationCodeOperations } from '@tasselli/sveltekit-bff/ceremonies';
import { bff } from '../../../../lib/server/bff';

export const POST = bff.operation(emailConfirmationCodeOperations.request);
