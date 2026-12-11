// Runs in Node and in workerd: the WebAuthn codecs and the failure mapping, with a stand-in for the browser.
import { afterEach, assert, test } from 'vitest';
import { createPasskey, createPasskeyEnrollment, decodeCreationOptions, decodeRequestOptions, fromBase64Url, getPasskey, passkeyFailureKey, passkeyTimeoutMs, runPasskeyCeremony, serializeCredential, supportsPasskeyAutofill, supportsPasskeys, toBase64Url } from './passkeys.ts';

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

test('autofill support needs passkey support and the browser to say so', async () => {
  assert.isFalse(await supportsPasskeyAutofill());
  stage();
  assert.isFalse(await supportsPasskeyAutofill());
  const key = (globals.window as { PublicKeyCredential: Record<string, unknown> }).PublicKeyCredential;
  key.isConditionalMediationAvailable = async () => true;
  assert.isTrue(await supportsPasskeyAutofill());
  key.isConditionalMediationAvailable = () => Promise.reject(new Error('no'));
  assert.isFalse(await supportsPasskeyAutofill());
});

test('a conditional request sets the mediation, has no time limit of its own and ends on the signal', async () => {
  const seen = stage({ native: true, credential: { toJSON: () => ({ id: 'a' }) } });
  await getPasskey({ challenge: 'x', timeout: 1 }, { conditional: true });
  assert.equal((seen[0] as { mediation?: string }).mediation, 'conditional');
  await getPasskey({ challenge: 'x' });
  assert.notProperty(seen[1], 'mediation');

  navigator.credentials.get = () => new Promise(() => {});
  const controller = new AbortController();
  const waiting = getPasskey({ challenge: 'x' }, { conditional: true, signal: controller.signal }).catch((error) => error.name);
  controller.abort();
  assert.equal(await waiting, 'AbortError');
  assert.equal(await getPasskey({ challenge: 'x' }, { conditional: true, timeoutMs: 5 }).catch((error) => error.name), 'TimeoutError');
  // The promise of an infinite limit is still pending after any timer set for it would have fired.
  const pending = runPasskeyCeremony(() => new Promise(() => {}), Infinity);
  assert.equal(await Promise.race([pending.catch(() => 'ended'), new Promise((resolve) => setTimeout(() => resolve('pending'), 20))]), 'pending');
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
  assert.deepEqual(serializeCredential({ toJSON: () => ({ id: 'a', type: 'public-key', clientExtensionResults: { credProps: { rk: true } } }) } as unknown as Credential), { id: 'a', type: 'public-key', clientExtensionResults: { credProps: { rk: true } } });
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

test('a credential whose own toJSON leaves out the extension results gets them from the credential, else empty', () => {
  const extensions = { credProps: { rk: true } };
  const partial = serializeCredential({ toJSON: () => ({ id: 'a', type: 'public-key' }), getClientExtensionResults: () => extensions } as unknown as Credential);
  assert.deepEqual(partial, { id: 'a', type: 'public-key', clientExtensionResults: extensions });
  assert.deepEqual(serializeCredential({ toJSON: () => ({ id: 'a', clientExtensionResults: null }) } as unknown as Credential), { id: 'a', clientExtensionResults: {} });
});

test('getPasskey and createPasskey hand the decoded options to the browser and answer the JSON credential', async () => {
  const seen = stage({ credential: { toJSON: () => ({ id: 'cred' }) } });
  assert.deepEqual(await getPasskey({ challenge: 'AQ' }), { id: 'cred', clientExtensionResults: {} });
  assert.deepEqual(await createPasskey({ challenge: 'AQ', user: { id: 'AQ' } }), { id: 'cred', clientExtensionResults: {} });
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

const failure = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as DOMException;
  }
  assert.fail('expected a rejection');
};

test('a stalled ceremony ends on its time limit or the caller\'s signal, and the browser call gets an abort signal', async () => {
  const never = (signal: AbortSignal) => ((seen = signal), new Promise<never>(() => {}));
  let seen: AbortSignal | undefined;
  const timedOut = await failure(runPasskeyCeremony(never, 20));
  assert.deepEqual([timedOut.name, seen?.aborted], ['TimeoutError', true]);
  assert.strictEqual(passkeyFailureKey(timedOut), 'kit.passkey.cancelled', 'the controls come back as for a cancel');
  const controller = new AbortController();
  const cancelled = runPasskeyCeremony(never, 60_000, controller.signal);
  controller.abort();
  assert.strictEqual((await failure(cancelled)).name, 'AbortError');
  const before = new AbortController();
  before.abort();
  let called = false;
  assert.strictEqual((await failure(runPasskeyCeremony(async () => ((called = true), 1), 60_000, before.signal))).name, 'AbortError');
  assert.isFalse(called, 'an aborted signal starts nothing');
  assert.strictEqual(await runPasskeyCeremony(async () => 7, 1_000), 7);
  assert.strictEqual(passkeyTimeoutMs({ timeout: 30_000 }), 35_000);
  assert.strictEqual(passkeyTimeoutMs({}), 125_000);
});

test('getPasskey and createPasskey hand the browser an abort signal and end on the caller\'s', async () => {
  globals.PublicKeyCredential = class {};
  globals.window = { isSecureContext: true, PublicKeyCredential: globals.PublicKeyCredential };
  const signals: AbortSignal[] = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { credentials: { get: (input: { signal: AbortSignal }) => (signals.push(input.signal), new Promise(() => {})), create: (input: { signal: AbortSignal }) => (signals.push(input.signal), new Promise(() => {})) } },
  });
  const controller = new AbortController();
  const pending = getPasskey({ challenge: 'AQID' }, { signal: controller.signal });
  controller.abort();
  assert.strictEqual((await failure(pending)).name, 'AbortError');
  assert.isTrue(signals[0]!.aborted);
  assert.strictEqual((await failure(createPasskey({ challenge: 'AQID', user: { id: 'AQ' } }, { timeoutMs: 10 }))).name, 'TimeoutError');
});

test('an enrollment keeps its options after a missing gesture, resumes once after a step-up and drops them on reset or expiry', async () => {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const expiresAt = new Date(clock + 300_000).toISOString();
  const log: string[] = [];
  let creates: (() => Promise<unknown>)[] = [];
  let begins: ((resume: () => Promise<boolean>) => Promise<{ publicKey: unknown; expiresAt: string } | undefined>)[] = [];
  const enrollment = createPasskeyEnrollment({
    begin: (resume) => (log.push('begin'), begins.shift()!(resume)),
    create: async () => (log.push('create'), creates.shift()!()),
    complete: async () => (log.push('complete'), true),
    hint: (reason) => log.push(`hint:${reason}`),
    fail: (error) => log.push(`fail:${(error as Error).name}`),
    now: () => clock,
  });
  const activation = () => Promise.reject(new DOMException('no gesture', 'NotAllowedError'));
  const options = { publicKey: { timeout: 60_000 }, expiresAt };

  begins = [async () => options];
  creates = [activation, async () => ({ id: 'c' })];
  assert.isFalse(await enrollment.run());
  assert.isTrue(enrollment.ready, 'the options are kept');
  assert.isTrue(await enrollment.run());
  assert.deepEqual(log, ['begin', 'create', 'fail:NotAllowedError', 'create', 'complete'], 'the second press reused the options: no second begin');

  // The begin needs a step-up: the dialog runs resume once; a resumed attempt that is refused again ends in a hint.
  log.length = 0;
  let resume!: () => Promise<boolean>;
  begins = [async (next) => ((resume = next), undefined), async (next) => ((resume = next), undefined)];
  assert.isFalse(await enrollment.run());
  assert.isFalse(await resume());
  assert.isFalse(await resume(), 'the resumed run never resumes again');
  assert.deepEqual(log, ['begin', 'begin', 'hint:proof']);

  // A resumed run without a gesture keeps the options and asks for a press.
  log.length = 0;
  begins = [async (next) => ((resume = next), undefined), async () => options];
  creates = [activation];
  await enrollment.run();
  assert.isFalse(await resume());
  assert.deepEqual(log, ['begin', 'begin', 'create', 'hint:activation']);
  assert.isTrue(enrollment.ready);
  enrollment.reset();
  assert.isFalse(enrollment.ready, 'reset drops the options');

  // Options with less than the ceremony time left are not reused.
  log.length = 0;
  begins = [async () => options, async () => ({ ...options, expiresAt: new Date(clock + 600_000).toISOString() })];
  creates = [activation, async () => ({ id: 'c' })];
  await enrollment.run();
  clock += 250_000;
  assert.isFalse(enrollment.ready);
  assert.isTrue(await enrollment.run());
  assert.deepEqual(log, ['begin', 'create', 'fail:NotAllowedError', 'begin', 'create', 'complete']);

  // A reset while a ceremony runs (the session changed) ends the run without completing.
  log.length = 0;
  let finish!: (value: unknown) => void;
  begins = [async () => options];
  creates = [() => new Promise((resolve) => (finish = resolve))];
  const running = enrollment.run();
  await new Promise((resolve) => setTimeout(resolve, 0));
  enrollment.reset();
  finish({ id: 'late' });
  assert.isFalse(await running);
  assert.notInclude(log, 'complete');
});
