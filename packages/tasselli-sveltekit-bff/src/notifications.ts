import type { RequestEvent } from '@sveltejs/kit';
import * as core from '@tasselli/bff/notifications';
import type { Bff } from './index.ts';

// The SvelteKit entry: the names of the core, those that carry the event bound to RequestEvent.
export * from '@tasselli/bff/notifications';

export interface NotificationsOptions<Product> extends core.NotificationsOptions<Product, RequestEvent> {}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. */
export interface Notifications extends core.Notifications<RequestEvent> {}

/**
 * The inbox routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an invalid
 * `upstream` or allowlisted origin, and when the BFF's routes do not include `notificationRoutes(upstream)`; without the
 * removal among them only `remove` is off.
 */
export const createNotifications: <Product, State = unknown>(bff: Bff<Product, State>, options: NotificationsOptions<Product>) => Notifications = core.createNotifications;
