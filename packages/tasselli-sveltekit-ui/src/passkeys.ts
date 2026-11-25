// WebAuthn for the ceremonies. The BFF answers the options as a JSON object (`value.publicKey`, base64url strings) and
// takes the credential as a JSON object. The browser's own JSON codecs are used where they exist; a small decoder and
// encoder stand in elsewhere. Nothing here touches `window` until a function runs, so the module loads on a server.
import type { KitMessageKey } from './messages.js';

/** True in a browser that can run a passkey ceremony: a secure context with WebAuthn. */
export function supportsPasskeys(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === true && typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;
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
  const json = (credential as { toJSON?: () => unknown }).toJSON;
  if (typeof json === 'function') return object(json.call(credential), 'credential');
  const key = credential as PublicKeyCredential;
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

/** Asks the browser for a passkey assertion for the request options the BFF sent. */
export async function getPasskey(options: unknown): Promise<Json> {
  assertSupported();
  return serializeCredential(await navigator.credentials.get({ publicKey: decodeRequestOptions(options) }));
}

/** Asks the browser to create a passkey from the creation options the BFF sent. */
export async function createPasskey(options: unknown): Promise<Json> {
  assertSupported();
  return serializeCredential(await navigator.credentials.create({ publicKey: decodeCreationOptions(options) }));
}

/** The catalog message for a failed passkey ceremony: the browser's refusals have names, the rest is a general failure. */
export function passkeyFailureKey(error: unknown): KitMessageKey {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === 'NotAllowedError' || name === 'AbortError') return 'kit.passkey.cancelled';
  if (name === 'InvalidStateError') return 'kit.passkey.already_registered';
  if (name === 'NotSupportedError') return 'kit.passkey.not_supported';
  if (name === 'SecurityError') return 'kit.passkey.wrong_origin';
  return 'kit.passkey.failed';
}

/** True when the failure came from the browser's WebAuthn ceremony rather than from the BFF. */
export function isPasskeyFailure(error: unknown): boolean {
  return typeof DOMException !== 'undefined' && error instanceof DOMException;
}
