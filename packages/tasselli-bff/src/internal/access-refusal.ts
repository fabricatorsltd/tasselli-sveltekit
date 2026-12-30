import type { BffEvent } from '../core/event.ts';
import type { ContextOpenOptions, KitContext } from '../core/context.ts';
import type { Bff } from '../core/index.ts';
import { AppError } from './app-error.ts';

// The access policy's two answers to a request it does not let through: a Deny, and a policy it cannot read. From Tasselli
// 0.39 (`EvaluateEveryRequest`) any signed-in request can get one, a hub handshake included. The request did not run and
// the session is kept, so a caller waits and comes back.
const denied = 'Authentication.AccessDenied';
const refusals: Readonly<Record<string, number>> = { [denied]: 403, 'Authentication.AccessPolicyUnavailable': 503 };

/** True for one of the two codes with its own status. */
export function isAccessRefusal(status: number, code: unknown): code is string {
  return typeof code === 'string' && Object.hasOwn(refusals, code) && refusals[code] === status;
}

/**
 * True for an access refusal that came before the endpoint and its filters, so nothing read the ticket or the challenge the
 * request carried. `answer` is what the host answered that request: none when the refusal met a refresh before the send, or
 * the body the host's session scheme writes itself, exactly `{ code, traceId }`. Tasselli's session endpoints write that body
 * too, after they read their input (`/elevate`), but none of them takes a ticket or an enrolment challenge. Any other shape
 * proves nothing: Tasselli writes the envelope, or the host's own denial, also after it looked a ticket up.
 */
export const refusedBeforeEndpoint = (error: unknown, answer: { status: number; data: unknown } | undefined): error is AppError => {
  if (!(error instanceof AppError) || error.source !== 'backend' || !isAccessRefusal(error.status, error.code)) return false;
  if (!answer) return true;
  const { status, data } = answer;
  return !!data && typeof data === 'object' && Object.keys(data).every((name) => name === 'code' || name === 'traceId') && isAccessRefusal(status, (data as { code?: unknown }).code);
};

/** The most of a refused handshake's body that is read, and the longest it is waited for once its status arrived. */
export const refusalBodyBytes = 4 * 1024;
export const refusalBodyMs = 2_000;

/** True for a status whose body may name an access refusal: no other handshake answer has its body read. */
export const mayRefuseAccess = (status: number) => Object.values(refusals).includes(status);

/** The access refusal a handshake's body names, flat or in Tasselli's envelope; undefined for anything else in it. */
export function accessRefusalIn(status: number, text: string): string | undefined {
  let body: { code?: unknown; error?: { code?: unknown } | null } | null;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  const code = body?.code ?? body?.error?.code;
  return isAccessRefusal(status, code) ? code : undefined;
}

/** The access refusal a refused `Upgrade` fetch names, if it does. The body is always given up, read or not. */
export async function readAccessRefusal(answer: Response): Promise<string | undefined> {
  if (!mayRefuseAccess(answer.status) || !answer.body) {
    await answer.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = answer.body.getReader();
  const read = async () => {
    const decoder = new TextDecoder();
    let text = '';
    for (let size = 0; ; ) {
      const { done, value } = await reader.read();
      if (done) return accessRefusalIn(answer.status, text + decoder.decode());
      size += value.byteLength;
      if (size > refusalBodyBytes) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([read().catch(() => undefined), new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), refusalBodyMs)))]);
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
  }
}

/** The error that carries a handshake's access refusal to the browser, or undefined when `code` is not one. */
export const accessRefusalError = (status: number, code: unknown): AppError | undefined =>
  isAccessRefusal(status, code) ? new AppError(code, status, { source: 'backend' }) : undefined;

// What the context remembers of a refused place. A refresh from there ends the session (Tasselli's `ReevaluateOnRefresh`, on
// by default), so work a page does on its own (`background`: a beat, a usage batch, an inbox read, a prepare, a stream) never
// renews while the mark is set: it answers the refusal itself, and a request of the person renews or ends the session.
// Set by a 403 `AccessDenied` to such work, to the state read without a tenant or to a hub handshake. Cleared by a refresh,
// an accepted state, background work that passed and a change of identity; not by any answer that passes, since a route that
// needs no session answers from anywhere. A 503 `AccessPolicyUnavailable` leaves it as it is: it says nothing about the
// place, and a refresh that meets it ends nothing.
const mark = 'accessRefused';
const markOf = (context: KitContext<unknown>) => context as { [mark]?: true };

export const placeRefused = (context: KitContext<unknown>): boolean => markOf(context)[mark] === true;

export function notePlace(context: KitContext<unknown>, refused: boolean): void {
  if (refused) markOf(context)[mark] = true;
  else delete markOf(context)[mark];
}

/** True for the refusal of a place, which sets the mark. */
export const isPlaceRefusal = (status: number, code: unknown): boolean => status === 403 && isAccessRefusal(status, code);

/**
 * Refuses background work that would have to renew the session from a refused place: always, or with `facts` when the
 * access credential has `leftMs` or less.
 */
export function holdRenewal(context: KitContext<unknown>, facts?: { refreshable: boolean; accessExpiresAt: number | null }, leftMs = 0): void {
  if (!placeRefused(context) || (facts && (!facts.refreshable || (facts.accessExpiresAt !== null && facts.accessExpiresAt > Date.now() + leftMs)))) return;
  throw new AppError(denied, 403, { source: 'backend' });
}

/**
 * Keeps in the context what a hub handshake said of the place, once the context it was sent from is closed: only for the
 * credential (`cookie`) it was sent with.
 */
export async function noteHandshake<Product, State, E extends BffEvent = BffEvent>(bff: Bff<Product, State, E>, event: E, handshake: { hub: string; cookie: string }, refused: boolean, options?: ContextOpenOptions): Promise<void> {
  await bff.layer.withContext(event, async (context) => {
    if (new Headers(bff.session.strategy.requestHeaders(event, context, handshake.hub)).get('cookie') === handshake.cookie) notePlace(context, refused);
  }, options);
}

export const withoutRenewal = Symbol('withoutRenewal');
/** Request options of a call a page makes on its own. */
export interface BackgroundCall {
  [withoutRenewal]?: true;
}
export const background: BackgroundCall = Object.freeze({ [withoutRenewal]: true as const });
