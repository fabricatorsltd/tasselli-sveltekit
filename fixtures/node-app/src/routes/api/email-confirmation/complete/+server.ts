import { emailConfirmationOperation } from '@fabricatorsltd/tasselli-sveltekit-bff/ceremonies';
import { bff } from '../../../../lib/server/bff';

export const POST = bff.operation(emailConfirmationOperation);
