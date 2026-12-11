// WebAuthn for the ceremonies. The BFF answers the options as a JSON object (`value.publicKey`, base64url strings) and
// takes the credential as a JSON object. The browser's own JSON codecs are used where they exist; a small decoder and
// encoder stand in elsewhere. Nothing here touches `window` until a function runs, so the module loads on a server.
import type { KitMessageKey } from './messages.js';

/** True in a browser that can run a passkey ceremony: a secure context with WebAuthn. */
export function supportsPasskeys(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === true && typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;
}

/** True in a browser that can offer passkeys in a field's autofill (`getPasskey` with `conditional`). */
export async function supportsPasskeyAutofill(): Promise<boolean> {
  if (!supportsPasskeys()) return false;
  try {
    return (await window.PublicKeyCredential.isConditionalMediationAvailable?.()) === true;
  } catch {
    return false;
  }
}

type Json = Record<string, unknown>;

function object(value: unknown, what: string): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`The passkey ${what} are not an object.`);
  return value as Json;
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new TypeError(`The passkey ${what} is missing.`);
  return value;
}

/** Base64url (no padding) to bytes. */
export function fromBase64Url(value: string): ArrayBuffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

/** Bytes to base64url without padding. */
export function toBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function descriptors(value: unknown): PublicKeyCredentialDescriptor[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => ({ ...object(item, 'credential'), id: fromBase64Url(text((item as Json).id, 'credential id')) }) as unknown as PublicKeyCredentialDescriptor);
}

/** The creation options of the BFF as the object `navigator.credentials.create` takes. */
export function decodeCreationOptions(value: unknown): PublicKeyCredentialCreationOptions {
  const native = (globalThis as { PublicKeyCredential?: { parseCreationOptionsFromJSON?: (json: unknown) => PublicKeyCredentialCreationOptions } }).PublicKeyCredential;
  const json = object(value, 'options');
  if (typeof native?.parseCreationOptionsFromJSON === 'function') return native.parseCreationOptionsFromJSON(json);
  const user = object(json.user, 'user');
  const exclude = descriptors(json.excludeCredentials);
  return { ...json, challenge: fromBase64Url(text(json.challenge, 'challenge')), user: { ...user, id: fromBase64Url(text(user.id, 'user id')) }, ...(exclude ? { excludeCredentials: exclude } : {}) } as unknown as PublicKeyCredentialCreationOptions;
}

/** The request options of the BFF as the object `navigator.credentials.get` takes. */
export function decodeRequestOptions(value: unknown): PublicKeyCredentialRequestOptions {
  const native = (globalThis as { PublicKeyCredential?: { parseRequestOptionsFromJSON?: (json: unknown) => PublicKeyCredentialRequestOptions } }).PublicKeyCredential;
  const json = object(value, 'options');
  if (typeof native?.parseRequestOptionsFromJSON === 'function') return native.parseRequestOptionsFromJSON(json);
  const allow = descriptors(json.allowCredentials);
  return { ...json, challenge: fromBase64Url(text(json.challenge, 'challenge')), ...(allow ? { allowCredentials: allow } : {}) } as unknown as PublicKeyCredentialRequestOptions;
}

/** The credential as the JSON object the BFF takes (at most 16 KB). */
export function serializeCredential(credential: Credential | null): Json {
  if (!credential) throw new DOMException('No credential was returned.', 'NotAllowedError');
  const key = credential as PublicKeyCredential;
  const json = (credential as { toJSON?: () => unknown }).toJSON;
  if (typeof json === 'function') {
    // A password manager's own credential (1Password) can leave clientExtensionResults out, which Tasselli refuses.
    const own = object(json.call(credential), 'credential');
    return own.clientExtensionResults == null ? { ...own, clientExtensionResults: key.getClientExtensionResults?.() ?? {} } : own;
  }
  const response = key.response as AuthenticatorResponse & { attestationObject?: ArrayBuffer; authenticatorData?: ArrayBuffer; signature?: ArrayBuffer; userHandle?: ArrayBuffer | null; getTransports?: () => string[] };
  const out: Json = { clientDataJSON: toBase64Url(response.clientDataJSON) };
  if (response.attestationObject) {
    out.attestationObject = toBase64Url(response.attestationObject);
    if (typeof response.getTransports === 'function') out.transports = response.getTransports();
  } else {
    out.authenticatorData = toBase64Url(response.authenticatorData!);
    out.signature = toBase64Url(response.signature!);
    if (response.userHandle) out.userHandle = toBase64Url(response.userHandle);
  }
  return { id: key.id, rawId: toBase64Url(key.rawId), type: key.type, response: out, clientExtensionResults: key.getClientExtensionResults?.() ?? {} };
}

function assertSupported(): void {
  if (!supportsPasskeys()) throw new DOMException('Passkeys are not available here.', 'NotSupportedError');
}

/** The ceremony time when the options name none, and the margin that lets the browser's own timeout report first. */
export const passkeyDefaultTimeoutMs = 120_000;
const passkeyMarginMs = 5_000;

/** How long a ceremony may run: the options' `timeout` (ms) when it is a positive number, else 2 minutes, plus 5 s. */
export function passkeyTimeoutMs(options: unknown): number {
  const timeout = options && typeof options === 'object' ? (options as { timeout?: unknown }).timeout : undefined;
  return (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 600_000) : passkeyDefaultTimeoutMs) + passkeyMarginMs;
}

/** How a ceremony call can be ended: the caller's signal, and a time limit (defaults to `passkeyTimeoutMs`). */
export interface PasskeyCallOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A `getPasskey` call. */
export interface GetPasskeyOptions extends PasskeyCallOptions {
  /**
   * Conditional mediation: no prompt, the browser offers the passkeys in the autofill of a field with
   * `autocomplete="username webauthn"`, and the call waits for the person to pick one. It needs
   * `supportsPasskeyAutofill()` and discoverable options, and has no time limit unless `timeoutMs` sets one. A browser
   * runs one passkey request at a time: abort this one with `signal` before another, or when the person signs in
   * another way.
   */
  conditional?: boolean;
}

const interrupted = (name: 'TimeoutError' | 'AbortError') => new DOMException('The passkey request was interrupted.', name);

/**
 * Runs a WebAuthn call with an abort signal that fires on the time limit (`TimeoutError`) or on the caller's signal
 * (`AbortError`); an infinite limit never fires. The promise settles then even when the browser never answers the abort, as a password manager that
 * hides its prompt can leave it; the timer and the listener are always released.
 */
export function runPasskeyCeremony<T>(call: (signal: AbortSignal) => Promise<T>, timeoutMs: number, external?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  let release = () => {};
  const stopped = new Promise<never>((_, reject) => {
    const stop = (name: 'TimeoutError' | 'AbortError') => {
      controller.abort(interrupted(name));
      reject(interrupted(name));
    };
    const timer = Number.isFinite(timeoutMs) ? setTimeout(() => stop('TimeoutError'), timeoutMs) : undefined;
    const onAbort = () => stop('AbortError');
    if (external?.aborted) onAbort();
    else external?.addEventListener('abort', onAbort, { once: true });
    release = () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', onAbort);
    };
  });
  stopped.catch(() => {});
  let started: Promise<T>;
  try {
    started = controller.signal.aborted ? stopped : call(controller.signal);
  } catch (error) {
    started = Promise.reject(error);
  }
  return Promise.race([started, stopped]).finally(release);
}

/** Asks the browser for a passkey assertion for the request options the BFF sent; ends on `signal` or the time limit. */
export async function getPasskey(options: unknown, call: GetPasskeyOptions = {}): Promise<Json> {
  assertSupported();
  const publicKey = decodeRequestOptions(options);
  const { conditional, timeoutMs = conditional ? Infinity : passkeyTimeoutMs(options) } = call;
  return serializeCredential(
    await runPasskeyCeremony((signal) => navigator.credentials.get({ publicKey, signal, ...(conditional ? { mediation: 'conditional' as const } : {}) }), timeoutMs, call.signal),
  );
}

/** Asks the browser to create a passkey from the creation options the BFF sent; ends on `signal` or the time limit. */
export async function createPasskey(options: unknown, call: PasskeyCallOptions = {}): Promise<Json> {
  assertSupported();
  const publicKey = decodeCreationOptions(options);
  return serializeCredential(await runPasskeyCeremony((signal) => navigator.credentials.create({ publicKey, signal }), call.timeoutMs ?? passkeyTimeoutMs(options), call.signal));
}

/** True for a ceremony the browser refused for lack of a user gesture (Safari and iOS after a round trip). */
export function isActivationFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'NotAllowedError';
}

/** What a passkey enrollment does against the BFF and the browser. */
export interface PasskeyEnrollmentIo<O extends { publicKey: unknown; expiresAt?: string }> {
  /** The begin request; `resume` is what a step-up dialog runs after a successful verification (once). */
  begin(resume: () => Promise<boolean>): Promise<O | undefined>;
  /** The browser ceremony for the options; defaults to `createPasskey(options.publicKey, { signal })`. */
  create?(options: O, signal: AbortSignal | undefined): Promise<unknown>;
  /** The completion request; true when the passkey was registered. */
  complete(credential: unknown): Promise<boolean>;
  /** Tells the page why the person has to press again: a missing gesture, or a step-up that could not resume. */
  hint?(reason: 'activation' | 'proof'): void;
  fail?(error: unknown): void;
  now?(): number;
}

/**
 * A passkey enrollment that survives a step-up and a missing user gesture. The options of a begin are kept when the
 * browser refuses the ceremony for lack of a gesture, so the next press goes straight to the ceremony and the
 * completion, without a second begin (and a second verification). Kept options are reused only while at least the
 * ceremony time (at most a minute) of their life is left. After a step-up the enrollment resumes by itself once; a
 * resumed attempt that is refused again ends in a hint, never in a loop. `reset()` drops kept options: call it on
 * cancel, on a session change and when the panel closes. `run({ signal })` cancels the ceremony.
 */
export function createPasskeyEnrollment<O extends { publicKey: unknown; expiresAt?: string }>(io: PasskeyEnrollmentIo<O>) {
  let kept: O | undefined;
  let generation = 0;
  const now = () => (io.now ?? Date.now)();
  const usable = (options: O | undefined) => {
    const expires = options?.expiresAt ? Date.parse(options.expiresAt) : NaN;
    return options && Number.isFinite(expires) && expires - now() >= Math.min(passkeyTimeoutMs(options.publicKey), 60_000) ? options : undefined;
  };
  async function run(call: { signal?: AbortSignal; resumed?: boolean } = {}): Promise<boolean> {
    const resumed = call.resumed === true;
    const mine = generation;
    let options = usable(kept);
    kept = undefined;
    try {
      const resume = resumed
        ? async () => {
            io.hint?.('proof');
            return false;
          }
        : () => run({ resumed: true });
      options ??= await io.begin(resume);
      if (!options || mine !== generation) return false;
      let credential: unknown;
      try {
        credential = await (io.create ? io.create(options, call.signal) : createPasskey(options.publicKey, { signal: call.signal }));
      } catch (error) {
        // The challenge is still open at the backend: a later press reuses it without a new begin or verification.
        if (isActivationFailure(error) && mine === generation && usable(options)) {
          kept = options;
          if (resumed) {
            io.hint?.('activation');
            return false;
          }
        }
        throw error;
      }
      if (mine !== generation) return false;
      return await io.complete(credential);
    } catch (error) {
      io.fail?.(error);
      return false;
    }
  }
  return {
    run,
    /** Drops kept options and makes a run in progress end without completing. */
    reset() {
      kept = undefined;
      generation += 1;
    },
    /** Whether a press can reuse kept options now. */
    get ready() {
      return usable(kept) !== undefined;
    },
  };
}

/** The catalog message for a failed passkey ceremony: the browser's refusals have names, the rest is a general failure. */
export function passkeyFailureKey(error: unknown): KitMessageKey {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === 'NotAllowedError' || name === 'AbortError' || name === 'TimeoutError') return 'kit.passkey.cancelled';
  if (name === 'InvalidStateError') return 'kit.passkey.already_registered';
  if (name === 'NotSupportedError') return 'kit.passkey.not_supported';
  if (name === 'SecurityError') return 'kit.passkey.wrong_origin';
  return 'kit.passkey.failed';
}

/** True when the failure came from the browser's WebAuthn ceremony rather than from the BFF. */
export function isPasskeyFailure(error: unknown): boolean {
  return typeof DOMException !== 'undefined' && error instanceof DOMException;
}
