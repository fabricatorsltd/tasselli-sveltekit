// What the BFF needs of a request and no framework owns. SvelteKit's RequestEvent has all of it.

export interface BffCookieOptions {
  path: string;
  domain?: string;
  encode?: (value: string) => string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  partitioned?: boolean;
  priority?: 'low' | 'medium' | 'high';
  sameSite?: boolean | 'lax' | 'strict' | 'none';
  secure?: boolean;
}

/** One object per HTTP request, also across copies of the event: the BFF keys its state for a request by it. */
export interface BffCookies {
  get(name: string): string | undefined;
  getAll(): { name: string; value: string }[];
  set(name: string, value: string, options: BffCookieOptions): void;
  delete(name: string, options: BffCookieOptions): void;
  serialize(name: string, value: string, options: BffCookieOptions): string;
}

export interface BffEvent {
  readonly request: Request;
  readonly url: URL;
  readonly params: Readonly<Partial<Record<string, string>>>;
  readonly route: { readonly id: string | null };
  readonly cookies: BffCookies;
  readonly locals: object;
  readonly platform?: unknown;
  readonly isSubRequest: boolean;
  getClientAddress(): string;
  setHeaders(headers: Readonly<Record<string, string>>): void;
}

export type BffHandler<E extends BffEvent = BffEvent> = (event: E) => Response | Promise<Response>;
