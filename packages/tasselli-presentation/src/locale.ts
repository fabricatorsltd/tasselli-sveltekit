// A person's saved language drives the UI language on every device. When the server reads it, it writes it into the
// UI locale cookie (Paraglide's by default) together with a source cookie holding the same value, which marks the UI
// cookie as written from the account rather than chosen on this device.

/** The attributes a cookie is written with, as SvelteKit's `cookies.set` takes them. */
interface CookieAttributes {
  encode?: (value: string) => string;
  maxAge?: number;
  expires?: Date;
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  partitioned?: boolean;
  priority?: 'low' | 'medium' | 'high';
  sameSite?: boolean | 'lax' | 'strict' | 'none';
}

/** The cookies of a request: SvelteKit's `event.cookies` is one. */
export interface LocaleCookies {
  get: (name: string, options?: { decode?: (value: string) => string | undefined }) => string | undefined;
  set: (name: string, value: string, options?: CookieAttributes) => void;
  delete: (name: string, options?: CookieAttributes) => void;
}

/** What `syncLocaleCookie` calls. It always names the path, so cookies that require one fit too: those of a `BffEvent`. */
interface WritableLocaleCookies {
  get: (name: string) => string | undefined;
  set: (name: string, value: string, options: CookieAttributes & { path: string }) => void;
  delete: (name: string, options: CookieAttributes & { path: string }) => void;
}

export interface LocaleCookieOptions {
  /** The UI locale cookie. Defaults to Paraglide's `PARAGLIDE_LOCALE`. */
  localeCookie?: string;
  /** Marks a UI locale cookie the server wrote from the saved preference. Defaults to `app-locale-source`. */
  localeSourceCookie?: string;
  /** Lifetime of both cookies in seconds. Defaults to 400 days, Paraglide's default. */
  maxAge?: number;
  /** The Secure attribute. Defaults to true; turn it off only for a plain-HTTP development host. */
  secure?: boolean;
}

export const localeCookieDefaults = Object.freeze({
  localeCookie: 'PARAGLIDE_LOCALE',
  localeSourceCookie: 'app-locale-source',
  maxAge: 34_560_000,
});

function names(options: LocaleCookieOptions) {
  return {
    locale: options.localeCookie ?? localeCookieDefaults.localeCookie,
    source: options.localeSourceCookie ?? localeCookieDefaults.localeSourceCookie,
    maxAge: options.maxAge ?? localeCookieDefaults.maxAge,
    attributes: { path: '/', httpOnly: false, secure: options.secure ?? true, sameSite: 'lax' } as const,
  };
}

/**
 * The language a person chose, to forward as `x-locale`: the saved preference when allowed, else the UI locale
 * cookie when allowed and chosen on this device. A cookie the server wrote from a saved preference is not a device
 * choice. Negotiated fallbacks (Accept-Language, the base locale) are not choices either: undefined lets the backend
 * apply its own default.
 */
export function chosenLocale(
  cookies: Pick<LocaleCookies, 'get'> | undefined,
  options: LocaleCookieOptions & { locales: readonly string[]; preferred?: string | null | undefined },
): string | undefined {
  const { locales, preferred } = options;
  if (preferred && locales.includes(preferred)) return preferred;
  const cookie = names(options);
  const value = cookies?.get(cookie.locale);
  return value && locales.includes(value) && cookies?.get(cookie.source) !== value ? value : undefined;
}

/**
 * Aligns the UI locale cookie with the saved preference read during this request. An allowed preference overwrites a
 * stale cookie and calls `apply` so the current render can switch too. Without one (null, or a locale the host no
 * longer serves), a cookie the server wrote earlier is removed while a device choice stays. `undefined` means the
 * preference is unknown and changes nothing. Once headers are sent the cookies cannot change; the browser switches
 * through `localeToApply` instead.
 */
export function syncLocaleCookie(
  cookies: WritableLocaleCookies | undefined,
  preferred: string | null | undefined,
  options: LocaleCookieOptions & { locales: readonly string[]; apply?: (locale: string) => void },
): void {
  if (!cookies || preferred === undefined) return;
  const cookie = names(options);
  const allowed = preferred !== null && options.locales.includes(preferred) ? preferred : null;
  try {
    if (allowed) {
      options.apply?.(allowed);
      if (cookies.get(cookie.locale) !== allowed || cookies.get(cookie.source) !== allowed) {
        cookies.set(cookie.locale, allowed, { ...cookie.attributes, maxAge: cookie.maxAge });
        cookies.set(cookie.source, allowed, { ...cookie.attributes, maxAge: cookie.maxAge });
      }
    } else if (cookies.get(cookie.source) !== undefined) {
      if (cookies.get(cookie.source) === cookies.get(cookie.locale)) cookies.delete(cookie.locale, cookie.attributes);
      cookies.delete(cookie.source, cookie.attributes);
    }
  } catch {
    // The response has already started; the browser switches on its own.
  }
}

/** The locale the rendered page should switch to, or undefined: no allowed preference, already there, or tried. */
export function localeToApply(
  preferred: string | null | undefined,
  rendered: string,
  locales: readonly string[],
  tried: boolean,
): string | undefined {
  return preferred && locales.includes(preferred) && preferred !== rendered && !tried ? preferred : undefined;
}

/** A storage key that records a switch for one session and locale, so a cookie that does not stick cannot loop. */
export function localeSwitchKey(sessionId: string, locale: string, prefix = 'kit.locale-switch'): string {
  return `${prefix}:${sessionId}:${locale}`;
}
