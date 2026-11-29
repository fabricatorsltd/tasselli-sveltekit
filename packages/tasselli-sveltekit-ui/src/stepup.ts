// The step-up ceremonies against the BFF operations of `/ceremonies`. The proof they produce is held by the BFF; the
// browser only learns that the verification succeeded. Plain TypeScript, so a product can run them without the dialog.
import type { CeremonyAuthState, CeremonyClient } from './ceremony.js';
import { getPasskey } from './passkeys.js';

export type StepUpMethod = 'password' | 'passkey' | 'totp';

export interface StepUpOptions {
  /** Whether this browser can run a passkey ceremony (`supportsPasskeys()`). Without it a passkey is not offered. */
  passkeys: boolean;
}

/**
 * The verifications the person can run now, from the authentication state: a password when the state lists password
 * reauthentication, an authenticator code or a passkey when step-up allows it and the person has enrolled one. A
 * recovery code and a provider are not offered: the Kit's BFF has no step-up route for them.
 */
export function stepUpMethods(state: CeremonyAuthState | undefined, { passkeys }: StepUpOptions): StepUpMethod[] {
  if (state?.status !== 'authenticated') return [];
  const { stepUp, reauthentication, factors } = state.identity;
  const methods: StepUpMethod[] = [];
  if (reauthentication.password) methods.push('password');
  if (passkeys && stepUp.methods.includes('passkey') && factors.passkeys > 0) methods.push('passkey');
  if (stepUp.methods.includes('totp') && factors.totp) methods.push('totp');
  return methods;
}

/** Reauthenticates with the password. The BFF holds the proof. */
export async function verifyWithPassword(client: CeremonyClient, password: string): Promise<void> {
  await client.operation('/reauthentication/password', { password });
}

/** Starts the authenticator step-up; the code goes to `completeTotp`. */
export async function beginTotp(client: CeremonyClient): Promise<void> {
  await client.operation('/step-up/totp');
}

export async function completeTotp(client: CeremonyClient, code: string): Promise<void> {
  await client.operation('/step-up/totp/complete', { code });
}

/**
 * Runs the whole passkey step-up: the BFF's options, the browser's assertion, the BFF's check. The ceremony ends on
 * `signal` (AbortError) or after the options' timeout (TimeoutError), even when the browser never answers.
 */
export async function verifyWithPasskey(client: CeremonyClient, call: { signal?: AbortSignal } = {}): Promise<void> {
  const { value } = await client.operation<{ publicKey: unknown }>('/step-up/passkey');
  const credential = await getPasskey(value?.publicKey, { signal: call.signal });
  await client.operation('/step-up/passkey/complete', { credential });
}
