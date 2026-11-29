import type { RequestEvent } from '@sveltejs/kit';
import { bff } from './bff';

// What a product's server load does on every page: opens the context and hands the browser its CSRF token.
export const csrfOf = (event: RequestEvent) => bff.layer.withContext(event, (context) => bff.layer.csrfToken(event, context));
