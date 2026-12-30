import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/files';
import type { KitContext } from './context.ts';
import type { Elevation } from './elevation.ts';
import type { Session } from './session.ts';
import type { Transport } from './transport.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/files';

/**
 * Takes a file of a signed-in person and runs `action` with it, in the browser's context. The route of `path` must declare
 * `upload`. The request is checked first (`admitWrite`, the session, the type, the length and, on an `idempotent` route, the
 * `Idempotency-Key`), then read without the browser's lock, and then the lock is held for the action. When the session ended or
 * changed during the read, the answer is 409 `Bff.BindingChanged` and nothing is sent. The action makes its first backend call
 * within 10 seconds; the file is there until it ends, also for a repeat after a refresh. With `stepUp: true` the file goes
 * with an elevation window, never with a proof.
 */
export const withUpload: <T, Product = unknown, State = unknown>(
  bff: { readonly session: Session<Product, State>; readonly elevation?: Elevation<Product> },
  event: RequestEvent,
  path: string,
  action: (context: KitContext<Product>, file: core.UploadedBody) => Promise<T>,
  options?: core.SessionUploadOptions,
) => Promise<T> = core.withUpload;

/**
 * Takes a body that comes without a session, such as a signed webhook, and runs `action` with its bytes unchanged. It checks
 * neither a session nor CSRF, only the route, the type and the length. All its calls together get half of the budget.
 */
export const forwardUpload: <T>(transport: Transport, event: RequestEvent, path: string, action: (file: core.UploadedBody) => Promise<T>, options?: core.UploadOptions) => Promise<T> = core.forwardUpload;
