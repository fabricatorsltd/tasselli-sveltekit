import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import * as core from '@tasselli/bff/ceremonies';
import type { ContextLayer } from './context.ts';
import type { Elevation } from './elevation.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/ceremonies';

export interface CeremoniesOptions<Product, State = unknown> extends core.CeremoniesOptions<Product, State, RequestEvent> {}

export interface Ceremonies extends core.Ceremonies<RequestEvent> {}

/**
 * The email confirmation without JavaScript: a `load` for the page and two SvelteKit form actions, `request` and
 * `code`, that run the same operations as the browser client (the same admission, CSRF check, receipts and
 * refusals). The forms post `csrf` and `requestId` (from `load`) and, for `code`, the typed `code`. The challenge id
 * never leaves the BFF. `bff` is `createBff`'s answer; pass `headers` when `clientHeaders` renames the BFF's headers.
 */
export const emailConfirmationForm: <Product>(
  bff: { layer: ContextLayer<Product>; operation(path: string): RequestHandler },
  options?: { request?: string; code?: string; headers?: { csrf?: string; requestId?: string } },
) => { load: (event: RequestEvent) => Promise<core.EmailConfirmationFormPage>; actions: { request: (event: RequestEvent) => Promise<core.EmailConfirmationFormResult>; code: (event: RequestEvent) => Promise<core.EmailConfirmationFormResult> } } = core.emailConfirmationForm;

export const createCeremonies: <Product, State = unknown>(options: CeremoniesOptions<Product, State>) => Ceremonies = core.createCeremonies;
