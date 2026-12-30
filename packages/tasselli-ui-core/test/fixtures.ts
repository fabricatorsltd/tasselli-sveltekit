// Test doubles for the ceremony components: a state builder and a fake client that records its calls.
import type { CeremonyAnswer, CeremonyAuthState, CeremonyClient, CeremonyIdentity } from '../src/ceremony.js';

export function identity(overrides: Partial<CeremonyIdentity> = {}): CeremonyIdentity {
  return {
    userId: '0f8fad5b-d9cb-469f-a165-70867728950e',
    session: { id: 's1', assurance: 'primary' },
    degradedRecovery: false,
    factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false },
    mfa: { required: false, setupRequired: false, allowedFactors: ['totp', 'passkey'] },
    password: { changeRequired: false, policy: { minimumLength: 12, maximumLength: 128, minimumCharacterClasses: 0 } },
    loginMethods: ['password', 'passkey'],
    stepUp: { assurance: 'primary', methods: ['primary'] },
    reauthentication: { password: true, providers: [] },
    ...overrides,
  };
}

export const authenticated = (overrides: Partial<CeremonyIdentity> = {}, csrf = 'csrf-1', binding: string | null = 'binding-1'): CeremonyAuthState => ({ status: 'authenticated', identity: identity(overrides), csrf, ...(binding === null ? {} : { binding }) });
export const anonymous = (extra: { flowError?: string; flowErrorReason?: string; sessionError?: string; sessionErrorCode?: string; flow?: string } = {}, csrf = 'csrf-1'): CeremonyAuthState => ({ status: 'anonymous', csrf, ...extra });
export const secondFactor = (methods: string[] = ['totp', 'recovery'], expiresAt = Date.now() + 5 * 60_000): CeremonyAuthState => ({ status: 'second-factor-required', methods, expiresAt, csrf: 'csrf-2' });

export type Handler = (body: unknown, attempt: number) => CeremonyAnswer | Promise<CeremonyAnswer>;

export interface FakeClient extends CeremonyClient {
  readonly calls: Array<{ path: string; body: unknown; method: string }>;
  readonly reads: string[];
  /** Replaces the state `state()` answers. */
  setState(state: CeremonyAuthState): void;
  count(path: string): number;
}

/** `handlers` answer by operation path; a handler may throw (an `AppRequestError`-like) or answer `{ state, value }`. */
export function fakeClient(handlers: Record<string, Handler | CeremonyAnswer> = {}, initial: CeremonyAuthState = anonymous(), reads: Record<string, unknown> = {}): FakeClient {
  let current = initial;
  const calls: FakeClient['calls'] = [];
  const read: string[] = [];
  const attempts = new Map<string, number>();
  return {
    calls,
    reads: read,
    setState: (state) => (current = state),
    count: (path) => calls.filter((call) => call.path === path).length,
    state: async () => current,
    async operation(path, body = {}, options = {}) {
      calls.push({ path, body, method: options.method ?? 'POST' });
      const handler = handlers[path];
      if (!handler) throw Object.assign(new Error(`no handler for ${path}`), { code: 'Bff.RequestRejected', status: 404 });
      const attempt = (attempts.get(path) ?? 0) + 1;
      attempts.set(path, attempt);
      const answer = typeof handler === 'function' ? await handler(body, attempt) : handler;
      if (answer.state) current = answer.state;
      return answer as never;
    },
    async get(path) {
      read.push(path);
      const found = reads[path];
      if (found instanceof Error) throw found;
      if (found === undefined) throw Object.assign(new Error(`no read for ${path}`), { code: 'Bff.RequestRejected', status: 404 });
      return found as never;
    },
  };
}

/** A failed request as the presentation client raises it. */
export const failure = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { name: 'AppRequestError', code, status: 400, source: 'bff', ...extra });
