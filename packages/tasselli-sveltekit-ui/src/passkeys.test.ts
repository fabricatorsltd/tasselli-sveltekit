// Runs in Node and in workerd: the WebAuthn codecs and the failure mapping, with a stand-in for the browser.
import { afterEach, assert, test } from 'vitest';
import { createPasskey, decodeCreationOptions, decodeRequestOptions, fromBase64Url, getPasskey, passkeyFailureKey, serializeCredential, supportsPasskeys, toBase64Url } from './passkeys.ts';

const globals = globalThis as Record<string, unknown>;
const saved = { window: globals.window, navigator: globals.navigator, PublicKeyCredential: globals.PublicKeyCredential };

function stage(options: { native?: boolean; credential?: unknown; secure?: boolean } = {}) {
  const Key = options.native
    ? class {
        static parseCreationOptionsFromJSON = (json: unknown) => ({ parsed: 'creation', json });
        static parseRequestOptionsFromJSON = (json: unknown) => ({ parsed: 'request', json });
      }
    : class {};
  const seen: unknown[] = [];
  globals.PublicKeyCredential = Key;
  globals.window = { isSecureContext: options.secure ?? true, PublicKeyCredential: Key };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      credentials: {
        create: async (input: unknown) => (seen.push(input), options.credential),
        get: async (input: unknown) => (seen.push(input), options.credential),
      },
    },
  });
  return seen;
}

afterEach(() => {
  globals.window = saved.window;
  globals.PublicKeyCredential = saved.PublicKeyCredential;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: saved.navigator });
});

const bytes = (...values: number[]) => new Uint8Array(values).buffer;

test('base64url round-trips bytes and drops padding', () => {
  assert.equal(toBase64Url(bytes(251, 255, 254)), '-__-');
  assert.deepEqual([...new Uint8Array(fromBase64Url('-__-'))], [251, 255, 254]);
  assert.equal(toBase64Url(bytes(1)), 'AQ');
  assert.deepEqual([...new Uint8Array(fromBase64Url('AQ'))], [1]);
});

test('support needs a window, a secure context and WebAuthn', () => {
  assert.isFalse(supportsPasskeys());
  stage();
  assert.isTrue(supportsPasskeys());
  stage({ secure: false });
  assert.isFalse(supportsPasskeys());
});

test('without the browser codecs the options are decoded by hand', () => {
  stage();
  const request = decodeRequestOptions({ challenge: 'AQI', rpId: 'example.test', allowCredentials: [{ type: 'public-key', id: 'AQ' }] });
  assert.deepEqual([...new Uint8Array(request.challenge as ArrayBuffer)], [1, 2]);
  assert.equal(request.rpId, 'example.test');
  assert.deepEqual([...new Uint8Array(request.allowCredentials![0]!.id as ArrayBuffer)], [1]);
  const creation = decodeCreationOptions({ challenge: 'AQI', rp: { name: 'x' }, user: { id: 'Aw', name: 'a', displayName: 'A' }, excludeCredentials: [{ type: 'public-key', id: 'BA' }] });
  assert.deepEqual([...new Uint8Array(creation.user.id as ArrayBuffer)], [3]);
  assert.deepEqual([...new Uint8Array(creation.excludeCredentials![0]!.id as ArrayBuffer)], [4]);
});

test('with the browser codecs the options go through them', () => {
  stage({ native: true });
  assert.deepEqual(decodeRequestOptions({ challenge: 'x' }), { parsed: 'request', json: { challenge: 'x' } } as never);
  assert.deepEqual(decodeCreationOptions({ challenge: 'x' }), { parsed: 'creation', json: { challenge: 'x' } } as never);
});

test('options that are not an object, or lack a challenge, are refused', () => {
  stage();
  assert.throws(() => decodeRequestOptions('{"challenge":"x"}'), TypeError);
  assert.throws(() => decodeRequestOptions({}), TypeError);
  assert.throws(() => decodeCreationOptions({ challenge: 'AQ', user: {} }), TypeError);
});

test('a credential serializes through its own toJSON, else by hand for an assertion and an attestation', () => {
  assert.deepEqual(serializeCredential({ toJSON: () => ({ id: 'a', type: 'public-key' }) } as unknown as Credential), { id: 'a', type: 'public-key' });
  const assertion = serializeCredential({
    id: 'abc',
    rawId: bytes(1),
    type: 'public-key',
    response: { clientDataJSON: bytes(2), authenticatorData: bytes(3), signature: bytes(4), userHandle: bytes(5) },
    getClientExtensionResults: () => ({}),
  } as unknown as Credential);
  assert.deepEqual(assertion, { id: 'abc', rawId: 'AQ', type: 'public-key', response: { clientDataJSON: 'Ag', authenticatorData: 'Aw', signature: 'BA', userHandle: 'BQ' }, clientExtensionResults: {} });
  const attestation = serializeCredential({
    id: 'abc',
    rawId: bytes(1),
    type: 'public-key',
    response: { clientDataJSON: bytes(2), attestationObject: bytes(6), getTransports: () => ['internal'] },
  } as unknown as Credential);
  assert.deepEqual(attestation.response, { clientDataJSON: 'Ag', attestationObject: 'Bg', transports: ['internal'] });
  assert.throws(() => serializeCredential(null), /No credential/);
});

test('getPasskey and createPasskey hand the decoded options to the browser and answer the JSON credential', async () => {
  const seen = stage({ credential: { toJSON: () => ({ id: 'cred' }) } });
  assert.deepEqual(await getPasskey({ challenge: 'AQ' }), { id: 'cred' });
  assert.deepEqual(await createPasskey({ challenge: 'AQ', user: { id: 'AQ' } }), { id: 'cred' });
  assert.equal(seen.length, 2);
});

test('a ceremony without WebAuthn is refused as not supported', async () => {
  let name = '';
  try {
    await getPasskey({ challenge: 'AQ' });
  } catch (error) {
    name = (error as { name: string }).name;
  }
  assert.equal(name, 'NotSupportedError');
});

test('the browser refusals map to their messages, anything else to a general failure', () => {
  assert.equal(passkeyFailureKey({ name: 'NotAllowedError' }), 'kit.passkey.cancelled');
  assert.equal(passkeyFailureKey({ name: 'AbortError' }), 'kit.passkey.cancelled');
  assert.equal(passkeyFailureKey({ name: 'InvalidStateError' }), 'kit.passkey.already_registered');
  assert.equal(passkeyFailureKey({ name: 'NotSupportedError' }), 'kit.passkey.not_supported');
  assert.equal(passkeyFailureKey({ name: 'SecurityError' }), 'kit.passkey.wrong_origin');
  assert.equal(passkeyFailureKey(new TypeError('x')), 'kit.passkey.failed');
});
