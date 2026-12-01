import { emailForms } from '../../../lib/server/bff';
import type { Actions, PageServerLoad } from './$types';

// The signed-in email confirmation by code. Both steps work without JavaScript through these form actions.
export const load: PageServerLoad = async (event) => ({ email: await emailForms.load(event) });

export const actions: Actions = emailForms.actions;
