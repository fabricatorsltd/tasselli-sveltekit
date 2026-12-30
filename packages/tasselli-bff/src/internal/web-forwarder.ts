/**
 * A route that answers everything under its prefix by itself, in front of the route list: no origin check, no cookie, no
 * body limit but its own. Only the package makes one (`unsubscribeRoute`), so no product route can skip those checks.
 */
export interface WebForwarder {
  readonly prefix: string;
  answer(request: Request, url: URL, platform: unknown, clientAddress: () => string | undefined): Promise<Response>;
}

export const webForwarders = new WeakMap<object, WebForwarder>();
