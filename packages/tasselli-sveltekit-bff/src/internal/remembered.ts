import type { BffEvent } from '../core/event.ts';
import { sealRemembered, unsealRemembered } from './crypto.ts';
import type { BffStoreSettings } from './settings.ts';

// The remembered factor of Tasselli 0.34 (RFC 0002): the secret the backend issues once, after a second factor, and the
// device presents on a later login to skip that factor inside the zones the host lists, or on any network when it
// allows that. The browser holds it in a cookie of its own: sealed (AES-256-GCM under a subkey of the state key), so
// no script and no page ever reads it, and never inside the context, which a sign-out or an expiry replaces. It
// outlives both and goes only when the backend says it is gone (a forget route), its lifetime ends, or the browser
// drops it. The backend's own cookie is never kept anywhere: its secret moves from the Set-Cookie of a login answer
// into this one.

/** What the cookie holds: the secret, when it lapses, and until when the next primary login must not present it. */
export interface HeldRememberedFactor {
  secret: string;
  expiresAt: number;
  /** A request refused for a second factor (a tenant's entry): the next primary login says `useRememberedFactor: false` until then. */
  skipUntil?: number;
}

/** The secret as Tasselli writes it: 32 random bytes, unpadded base64url. */
export const rememberedSecretPattern = /^[A-Za-z0-9_-]{43}$/;

type CookieSettings = Pick<BffStoreSettings, 'contextCookie' | 'key' | 'previousKey'>;

/** The name of the BFF's remembered factor cookie: the context cookie's name and `-rf`. */
export const rememberedCookieName = (store: Pick<BffStoreSettings, 'contextCookie'>) => `${store.contextCookie}-rf`;

const attributes = { path: '/', secure: true, httpOnly: true, sameSite: 'strict' } as const;

/** The held factor, or undefined for none, a lapsed one or a cookie this Kit did not seal. */
export async function readRememberedFactor(event: Pick<BffEvent, 'cookies'>, store: CookieSettings | undefined): Promise<HeldRememberedFactor | undefined> {
  if (!store) return undefined;
  const raw = event.cookies.get(rememberedCookieName(store));
  if (!raw || raw.length > 512) return undefined;
  const value = (await unsealRemembered(store.key, raw, store.previousKey)) as { s?: unknown; e?: unknown; k?: unknown } | undefined;
  if (!value || typeof value !== 'object' || typeof value.s !== 'string' || !rememberedSecretPattern.test(value.s) || typeof value.e !== 'number' || !(value.e > Date.now())) return undefined;
  const skip = typeof value.k === 'number' && value.k > Date.now() ? { skipUntil: value.k } : {};
  return { secret: value.s, expiresAt: value.e, ...skip };
}

/** Keeps `held` in the browser until it lapses; the cookie's Max-Age is what is left of it. */
export async function holdRememberedFactor(event: Pick<BffEvent, 'cookies'>, store: CookieSettings, held: HeldRememberedFactor): Promise<void> {
  const left = Math.floor((held.expiresAt - Date.now()) / 1000);
  if (left <= 0) {
    dropRememberedFactor(event, store);
    return;
  }
  const sealed = await sealRemembered(store.key, { s: held.secret, e: held.expiresAt, ...(held.skipUntil === undefined ? {} : { k: held.skipUntil }) });
  event.cookies.set(rememberedCookieName(store), sealed, { ...attributes, maxAge: left });
}

/** Forgets the held factor: the cookie goes, whatever it held. */
export function dropRememberedFactor(event: Pick<BffEvent, 'cookies'>, store: CookieSettings | undefined): void {
  if (!store) return;
  const name = rememberedCookieName(store);
  if (event.cookies.get(name) !== undefined) event.cookies.delete(name, attributes);
}
