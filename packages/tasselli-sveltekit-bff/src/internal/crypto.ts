// Web Crypto helpers shared by the context layer and the session strategies. Runtime-neutral.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** A random token: 32 bytes as unpadded base64url (43 characters). */
export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The SHA-256 of `value` as unpadded base64url (43 characters, as a random token). */
export async function sha256Base64url(value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
}

/** Compares two strings in time independent of where they differ. */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  let difference = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index++) difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return difference === 0;
}

const hmacKey = (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

/** HMAC-SHA-256 of `value` under a base64url key, as base64url. */
export async function hmacSha256(key: string, value: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(fromBase64url(key)), encoder.encode(value))));
}

const csrfKeys = new Map<string, Promise<CryptoKey>>();

/**
 * The synchronizer token of a browser id: HMAC-SHA-256 of the id under a subkey of the state key, so it needs no
 * storage and changes with the id.
 */
export async function csrfTokenFor(stateKey: string, browserId: string): Promise<string> {
  let pending = csrfKeys.get(stateKey);
  if (!pending) {
    pending = (async () => {
      const derived = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(fromBase64url(stateKey)), encoder.encode('tasselli-sveltekit csrf v1')));
      return hmacKey(derived);
    })();
    csrfKeys.set(stateKey, pending);
  }
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', await pending, encoder.encode(browserId))));
}

const keys = new Map<string, Promise<CryptoKey>>();

function aesKey(key: string): Promise<CryptoKey> {
  let pending = keys.get(key);
  if (!pending) {
    pending = crypto.subtle.importKey('raw', fromBase64url(key), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    keys.set(key, pending);
  }
  return pending;
}

const subKeys = new Map<string, Promise<CryptoKey>>();
const flowLabel = encoder.encode('tasselli-sveltekit oidc flow v1');
const rememberedLabel = encoder.encode('tasselli-sveltekit remembered factor v1');
const recordLabel = encoder.encode('tasselli-sveltekit record v1');

// AES-256-GCM under a subkey of the state key per label, for the records of the store (read only, see `seal`) and for the cookies the browser holds
// as ciphertext only: the OIDC flow cookie never shows the context id it names, and the remembered factor cookie never
// shows the secret. A label seals only its own values: a value of one does not open as another.
function subKey(stateKey: string, label: Uint8Array<ArrayBuffer>, name: string): Promise<CryptoKey> {
  const id = `${name}:${stateKey}`;
  let pending = subKeys.get(id);
  if (!pending) {
    pending = (async () => {
      const derived = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(fromBase64url(stateKey)), label));
      return crypto.subtle.importKey('raw', derived, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    })();
    subKeys.set(id, pending);
  }
  return pending;
}

/**
 * AES-256-GCM with the browser id as additional data, so a record cannot be replayed under another id. Layout: iv
 * (12 bytes), tag (16 bytes), ciphertext. `json` is the value as JSON text. It still seals under the state key itself:
 * during a release instances on 0.9 read these records, and they do not know the subkey. The version after 0.10 seals
 * under the subkey, which `unseal` opens from now on.
 */
export async function seal(key: string, browserId: string, json: string): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(browserId) }, await aesKey(key), encoder.encode(json)),
  );
  const tag = encrypted.subarray(encrypted.length - 16);
  const ciphertext = encrypted.subarray(0, encrypted.length - 16);
  const out = new Uint8Array(12 + 16 + ciphertext.length);
  out.set(iv, 0);
  out.set(tag, 12);
  out.set(ciphertext, 28);
  return out;
}

/**
 * The value sealed under this key and browser id; throws when the bytes were changed or sealed otherwise. It opens a
 * record sealed under the state key itself and one under its subkey for records, which a later version writes. One sealed
 * under the `previous` state key opens too, and gets the current key with its next write.
 */
export async function unseal(key: string, browserId: string, sealed: Uint8Array, previous?: string): Promise<unknown> {
  if (sealed.length < 28) throw new TypeError('Sealed record too short.');
  const iv = sealed.slice(0, 12);
  const joined = new Uint8Array(sealed.length - 12);
  joined.set(sealed.subarray(28), 0);
  joined.set(sealed.subarray(12, 28), sealed.length - 28);
  const open = (opener: CryptoKey) => crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(browserId) }, opener, joined);
  const openUnder = async (stateKey: string) => open(await aesKey(stateKey)).catch(async () => open(await subKey(stateKey, recordLabel, 'record')));
  const plain = await openUnder(key).catch((error: unknown) => {
    if (previous === undefined) throw error;
    return openUnder(previous);
  });
  return JSON.parse(decoder.decode(plain));
}

async function sealWith(stateKey: string, label: Uint8Array<ArrayBuffer>, name: string, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: label }, await subKey(stateKey, label, name), encoder.encode(JSON.stringify(value))));
  const out = new Uint8Array(12 + encrypted.length);
  out.set(iv, 0);
  out.set(encrypted, 12);
  return base64url(out);
}

async function unsealWith(stateKey: string, label: Uint8Array<ArrayBuffer>, name: string, sealed: string): Promise<unknown> {
  try {
    const bytes = fromBase64url(sealed);
    if (bytes.length < 28) return undefined;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: label }, await subKey(stateKey, label, name), bytes.slice(12));
    return JSON.parse(decoder.decode(plain));
  } catch {
    return undefined;
  }
}

/** Seals `value` for the OIDC flow cookie, as unpadded base64url. */
export const sealFlow = (stateKey: string, value: unknown): Promise<string> => sealWith(stateKey, flowLabel, 'flow', value);

/** The value of a flow cookie sealed under this state key or the `previous` one, or undefined for anything else. */
export const unsealFlow = async (stateKey: string, sealed: string, previous?: string): Promise<unknown> =>
  (await unsealWith(stateKey, flowLabel, 'flow', sealed)) ?? (previous === undefined ? undefined : unsealWith(previous, flowLabel, 'flow', sealed));

/** Seals `value` for the remembered factor cookie, as unpadded base64url. */
export const sealRemembered = (stateKey: string, value: unknown): Promise<string> => sealWith(stateKey, rememberedLabel, 'remembered', value);

/** The value of a remembered factor cookie sealed under this state key or the `previous` one, or undefined for anything else. */
export const unsealRemembered = async (stateKey: string, sealed: string, previous?: string): Promise<unknown> =>
  (await unsealWith(stateKey, rememberedLabel, 'remembered', sealed)) ?? (previous === undefined ? undefined : unsealWith(previous, rememberedLabel, 'remembered', sealed));
