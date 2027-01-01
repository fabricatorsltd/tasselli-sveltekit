// The step-up ceremonies against the BFF operations of `/ceremonies`. The proof they produce is held by the BFF; the
// browser only learns that the verification succeeded. Plain TypeScript, so a product can run them without the dialog.
import type { CeremonyAuthState, CeremonyClient, CeremonyIdentity } from './ceremony.js';
import { getPasskey } from './passkeys.js';

export { approvalOperations, beginApproval, watchApproval, type ApprovalCode, type ApprovalEnd, type ApprovalEvents, type ApprovalPurpose } from './approval.js';

export type StepUpMethod = 'password' | 'passkey' | 'totp' | 'deviceKeyApproval';

export interface StepUpOptions {
  /** Whether this browser can run a passkey ceremony (`supportsPasskeys()`). Without it a passkey is not offered. */
  passkeys: boolean;
}

/**
 * The verifications the person can run now, from the authentication state: a password when the state lists password
 * reauthentication, an authenticator code or a passkey when step-up allows it and the person has enrolled one, and an
 * approval in the app when step-up lists it (Tasselli 0.39 lists it only for a person whose app holds a device key). A
 * recovery code is not offered: the Kit's BFF has no step-up route for it. A provider is `stepUpProviders`.
 */
export function stepUpMethods(state: CeremonyAuthState | undefined, { passkeys }: StepUpOptions): StepUpMethod[] {
  if (state?.status !== 'authenticated') return [];
  const { stepUp, reauthentication, factors } = state.identity;
  const methods: StepUpMethod[] = [];
  if (reauthentication.password) methods.push('password');
  if (passkeys && stepUp.methods.includes('passkey') && factors.passkeys > 0) methods.push('passkey');
  if (stepUp.methods.includes('totp') && factors.totp) methods.push('totp');
  if (stepUp.methods.includes('deviceKeyApproval')) methods.push('deviceKeyApproval');
  return methods;
}

/**
 * Whether the second factors come before the password and the providers in a choice of verifications. A first factor proves
 * the `primary` level only, so it does not serve a write that wants more: the refusal says so with `params.reason`
 * `Authentication.StepUpRequired` (409 `Bff.StepUpRequired`), or the state with a step-up level above `primary`. False when the
 * refusal is `Authentication.ReauthenticationRequired`, which only the first factor or a new sign-in resolves. Keep the
 * first factor in the choice: an access rule of the host asks for a step-up in the same words when any fresh proof will do.
 */
export function secondFactorFirst(state: CeremonyAuthState | undefined, error?: unknown): boolean {
  const raw = typeof error === 'object' && error !== null ? (error as { code?: unknown; params?: Record<string, unknown> }) : undefined;
  const reason = raw?.code === 'Bff.StepUpRequired' ? raw.params?.reason : undefined;
  if (reason === 'Authentication.ReauthenticationRequired') return false;
  return reason === 'Authentication.StepUpRequired' || (state?.status === 'authenticated' && state.identity.stepUp.assurance !== 'primary');
}

/**
 * What a step-up is for: `accountChange` (Tasselli 0.36, RFC 0010) begins it for a password or factor change of a host
 * in `FreshFactor` mode, whose proof only such a change accepts. Without it the step-up is the plain one.
 */
export type StepUpPurpose = 'accountChange';

const purposeBody = (purpose: StepUpPurpose | undefined) => (purpose === 'accountChange' ? { purpose } : undefined);

/** Reauthenticates with the password. The BFF holds the proof. */
export async function verifyWithPassword(client: CeremonyClient, password: string, purpose?: StepUpPurpose): Promise<void> {
  await client.operation('/reauthentication/password', { password, ...purposeBody(purpose) });
}

/** Starts the authenticator step-up; the code goes to `completeTotp`. */
export async function beginTotp(client: CeremonyClient, purpose?: StepUpPurpose): Promise<void> {
  const body = purposeBody(purpose);
  if (body) await client.operation('/step-up/totp', body);
  else await client.operation('/step-up/totp');
}

export async function completeTotp(client: CeremonyClient, code: string): Promise<void> {
  await client.operation('/step-up/totp/complete', { code });
}

/**
 * Runs the whole passkey step-up: the BFF's options, the browser's assertion, the BFF's check. The ceremony ends on
 * `signal` (AbortError) or after the options' timeout (TimeoutError), even when the browser never answers.
 */
export async function verifyWithPasskey(client: CeremonyClient, call: { signal?: AbortSignal; purpose?: StepUpPurpose } = {}): Promise<void> {
  const body = purposeBody(call.purpose);
  const { value } = body ? await client.operation<{ publicKey: unknown }>('/step-up/passkey', body) : await client.operation<{ publicKey: unknown }>('/step-up/passkey');
  const credential = await getPasskey(value?.publicKey, { signal: call.signal });
  await client.operation('/step-up/passkey/complete', { credential });
}

/**
 * The providers the person can verify with now (Tasselli 0.33): those the product serves through the BFF's
 * `providerReauthentication` (`offered`) that the state lists for provider reauthentication. The state lists linked
 * providers on older hosts too, which have no such route, so only the product's own list opens the option.
 */
export function stepUpProviders(state: CeremonyAuthState | undefined, offered: readonly string[]): string[] {
  if (state?.status !== 'authenticated' || offered.length === 0) return [];
  const listed = state.identity.reauthentication.providers;
  return offered.filter((provider, index) => listed.includes(provider) && offered.indexOf(provider) === index);
}

// A proof that has less than this left may lapse before the write that uses it arrives.
const proofMarginMs = 5_000;

/**
 * Whether the BFF already holds a step-up proof that serves `request` (Kit 0.4.3): unused, under this binding, with a
 * few seconds left. Any proof proves the first factor; for any other request it serves only when step-up asks for
 * Primary. A state from an older BFF says nothing, and the answer is false. A proof begun for an account change serves
 * only an `accountChange` request, and only such a proof does; the host judges its level.
 */
export function holdsFreshProof(state: CeremonyAuthState | undefined, request: { factor?: 'primary'; purpose?: StepUpPurpose } = {}): boolean {
  if (state?.status !== 'authenticated' || typeof state.stepUpProof?.expiresAt !== 'string') return false;
  const until = Date.parse(state.stepUpProof.expiresAt);
  if (!Number.isFinite(until) || until - Date.now() < proofMarginMs) return false;
  const change = state.stepUpProof.purpose === 'accountChange';
  if (change !== (request.purpose === 'accountChange')) return false;
  return change || request.factor === 'primary' || state.identity.stepUp.assurance === 'primary';
}

/**
 * What an account change needs (Tasselli 0.36, RFC 0010): the level its proof must reach (`primary`, `multiFactor` or
 * `phishingResistant`) and, when the host named them, the step-up methods that reach it here. An empty `methods` says
 * no method of this browser can: the subject's factor is a device key of a native app.
 */
export interface AccountChangeNeed {
  level?: string;
  methods?: readonly string[];
}

/**
 * The account change a refusal asks a step-up for: 409 `Bff.StepUpRequired` with `params.purpose: 'accountChange'`, as
 * the BFF answers Tasselli's 401 `Authentication.AccountChangeProofRequired`. Undefined for any other failure.
 */
export function accountChangeOf(error: unknown): AccountChangeNeed | undefined {
  const raw = typeof error === 'object' && error !== null ? (error as { code?: unknown; params?: Record<string, unknown> }) : undefined;
  if (raw?.code !== 'Bff.StepUpRequired' || raw.params?.purpose !== 'accountChange') return undefined;
  const level = typeof raw.params.level === 'string' ? raw.params.level : undefined;
  const methods = typeof raw.params.methods === 'string' ? raw.params.methods.split(',').filter(Boolean) : undefined;
  return { ...(level ? { level } : {}), ...(level && methods ? { methods } : {}) };
}

/** Whether the person has a second factor this browser can use: an authenticator, a passkey or, with approvals, the app that holds a device key. */
export const holdsSecondFactor = ({ factors, stepUp }: CeremonyIdentity): boolean => factors.totp || factors.passkeys > 0 || stepUp.methods.includes('deviceKeyApproval');

/**
 * The step-up a product's own screen asks before an account change (a password change, a forced one included): a
 * request for `ui.stepUp` with `purpose: 'accountChange'`, when the state says the host is in `FreshFactor` mode and the
 * person has a factor. Undefined otherwise, and the change is sent as before: in `Session` mode, and for a person
 * without a factor, whose session or current password still counts. `level` is `multiFactor` unless given.
 */
export function accountChangeRequest(state: CeremonyAuthState | undefined, level = 'multiFactor'): { error: undefined; purpose: StepUpPurpose; accountChange: AccountChangeNeed } | undefined {
  if (state?.status !== 'authenticated' || !state.identity.accountChange) return undefined;
  if (!holdsSecondFactor(state.identity)) return undefined;
  return { error: undefined, purpose: 'accountChange', accountChange: { level } };
}

// The page a provider verification comes back to: this one, query included, when it is a plain local path the BFF
// takes (the BFF and Tasselli check it again).
const returnPathPattern = /^\/[A-Za-z0-9._~/-]*(?:\?(?:[A-Za-z0-9._~!$&'()*+,;=:@/?-]|%[0-9A-Fa-f]{2})*)?$/;
const refusedEncoding = /%(?:[01][0-9A-Fa-f]|7[Ff]|2[Ff]|5[Cc]|25)/;

/** This page as a provider verification's return path, or undefined when the BFF would refuse it. */
export function currentReturnPath(): string | undefined {
  if (typeof location === 'undefined') return undefined;
  const here = `${location.pathname}${location.search}`;
  return here.length <= 512 && returnPathPattern.test(here) && !here.includes('//') && !refusedEncoding.test(here) ? here : undefined;
}

/** The BFF operation that begins a provider verification, as `providerReauthentication` serves it. */
export const providerVerificationPath = (provider: string) => `/reauthentication/external/${provider}/begin`;

/**
 * What a page left for itself before a provider verification took the browser away: the provider, the session that
 * began it, what the asker resumes (`StepUpRequest.resume`) and until when (Tasselli keeps the handoff 5 minutes). Kept
 * in this tab's `sessionStorage`; it grants nothing, the BFF holds the flow.
 */
export interface ProviderReturn {
  provider: string;
  session: string;
  resume?: Readonly<Record<string, string>>;
  /** The verification was begun for an account change (Tasselli 0.36): its completion names that purpose. */
  purpose?: StepUpPurpose;
  expiresAt: number;
}

const returnKey = 'kit.reauthentication';
const returnLifetimeMs = 5 * 60_000;

function storage(): Storage | undefined {
  try {
    return typeof sessionStorage === 'undefined' ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
}

// A path that stays on this origin once the browser resolves it: `//host` and `/\host` leave it.
function sameSitePath(target: unknown): target is string {
  if (typeof target !== 'string' || !target.startsWith('/') || target.includes('\\')) return false;
  try {
    return new URL(target, location.origin).origin === location.origin;
  } catch {
    return false;
  }
}

/**
 * Begins a provider verification: the BFF begin (`path`, by default `providerVerificationPath(provider)`), then the
 * return marker for `session`. `returnPath` (Kit 0.4.3, for example `currentReturnPath()`) names the page to come back
 * to instead of the entry's own; only a `providerReauthentication` entry of Kit 0.4.3 takes it. Answers the path of this site to open (the BFF's navigate route); the caller opens it,
 * and the page leaves.
 */
export async function beginProviderVerification(
  client: CeremonyClient,
  provider: string,
  options: { session: string; path?: string; resume?: Readonly<Record<string, string>>; returnPath?: string; purpose?: StepUpPurpose },
): Promise<string> {
  const path = options.path ?? providerVerificationPath(provider);
  const { value } = await client.operation<{ navigate?: unknown }>(path, ...(options.returnPath === undefined ? [] : [{ returnPath: options.returnPath }]));
  const target = value?.navigate;
  if (!sameSitePath(target)) throw new TypeError('The provider address is not a path of this site.');
  const back: ProviderReturn = { provider, session: options.session, ...(options.resume ? { resume: { ...options.resume } } : {}), ...(options.purpose === 'accountChange' ? { purpose: options.purpose } : {}), expiresAt: Date.now() + returnLifetimeMs };
  try {
    storage()?.setItem(returnKey, JSON.stringify(back));
  } catch {
    // Without storage the page cannot resume by itself: the person runs the action again.
  }
  return target;
}

/**
 * Whether this tab holds a live return marker of the kind asked for, without reading or removing it: a page reads its
 * state only then. `accepts` (for a `resume` marker) narrows it to the markers the asker owns.
 */
export function hasProviderReturn(kind: 'resume' | 'plain', accepts?: (resume: Readonly<Record<string, string>>) => boolean): boolean {
  try {
    const raw = storage()?.getItem(returnKey);
    const back = raw ? (JSON.parse(raw) as Partial<ProviderReturn>) : undefined;
    const resumes = typeof back?.resume === 'object' && back.resume !== null;
    return typeof back?.expiresAt === 'number' && back.expiresAt > Date.now() && resumes === (kind === 'resume') && (!accepts || !resumes || accepts(back.resume!));
  } catch {
    return false;
  }
}

/**
 * Takes this tab's return marker when it belongs to `session`, is still alive and is of the kind asked for (`resume`:
 * one an asker left something to resume in, narrowed by `accepts` to the asker's own; `plain`: one without), and removes
 * it. Any other marker stays for its own reader, unless it is expired or names another session, which removes it.
 */
export function takeProviderReturn(session: string | undefined, kind: 'resume' | 'plain', accepts?: (resume: Readonly<Record<string, string>>) => boolean): ProviderReturn | undefined {
  const store = storage();
  let back: Partial<ProviderReturn> | undefined;
  try {
    const raw = store?.getItem(returnKey);
    back = raw ? (JSON.parse(raw) as Partial<ProviderReturn>) : undefined;
  } catch {
    back = undefined;
  }
  if (!back) return undefined;
  const valid = typeof back.provider === 'string' && typeof back.session === 'string' && typeof back.expiresAt === 'number' && back.expiresAt > Date.now();
  if (!valid || back.session !== session) {
    store?.removeItem(returnKey);
    return undefined;
  }
  const resumes = typeof back.resume === 'object' && back.resume !== null;
  if (resumes !== (kind === 'resume')) return undefined;
  // A marker some other asker left stays for it.
  if (accepts && resumes && !accepts(back.resume!)) return undefined;
  store?.removeItem(returnKey);
  return back as ProviderReturn;
}

/**
 * Turns the provider's answer into a step-up proof the BFF holds, once the browser came back from the provider. With
 * `purpose` (the return marker's) the proof serves an account change.
 */
export async function completeProviderVerification(client: CeremonyClient, purpose?: StepUpPurpose): Promise<void> {
  const body = purposeBody(purpose);
  if (body) await client.operation('/reauthentication/external/complete', body);
  else await client.operation('/reauthentication/external/complete');
}
