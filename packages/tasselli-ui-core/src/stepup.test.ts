// Runs in Node and in workerd: the step-up method rules and the operations they call.
import { assert, test } from 'vitest';
import { anonymous, authenticated, fakeClient } from '../test/fixtures.ts';
import { accountChangeOf, accountChangeRequest, beginTotp, completeProviderVerification, completeTotp, holdsFreshProof, providerVerificationPath, secondFactorFirst, stepUpMethods, stepUpProviders, verifyWithPassword } from './stepup.ts';

test('a password is offered when the state lists password reauthentication', () => {
  assert.deepEqual(stepUpMethods(authenticated(), { passkeys: true }), ['password']);
  assert.deepEqual(stepUpMethods(authenticated({ reauthentication: { password: false, providers: [] } }), { passkeys: true }), []);
});

test('an authenticator code needs the method in step-up and an enrolled authenticator', () => {
  const strong = { stepUp: { assurance: 'strong', methods: ['passkey', 'totp'] }, reauthentication: { password: false, providers: [] } };
  assert.deepEqual(stepUpMethods(authenticated({ ...strong, factors: { password: true, totp: true, passkeys: 0, recoveryCodes: false } }), { passkeys: true }), ['totp']);
  assert.deepEqual(stepUpMethods(authenticated({ ...strong, factors: { password: true, totp: false, passkeys: 0, recoveryCodes: false } }), { passkeys: true }), []);
});

test('a passkey also needs a browser that can run it', () => {
  const state = authenticated({ stepUp: { assurance: 'strong', methods: ['passkey', 'totp'] }, reauthentication: { password: true, providers: [] }, factors: { password: true, totp: true, passkeys: 2, recoveryCodes: true } });
  assert.deepEqual(stepUpMethods(state, { passkeys: true }), ['password', 'passkey', 'totp']);
  assert.deepEqual(stepUpMethods(state, { passkeys: false }), ['password', 'totp']);
});

test('recovery codes and providers are not step-up methods, and nothing is offered without a session', () => {
  const state = authenticated({ stepUp: { assurance: 'strong', methods: ['recovery'] }, reauthentication: { password: false, providers: ['google'] } });
  assert.deepEqual(stepUpMethods(state, { passkeys: true }), []);
  assert.deepEqual(stepUpMethods(anonymous(), { passkeys: true }), []);
  assert.deepEqual(stepUpMethods(undefined, { passkeys: true }), []);
});

test('an approval in the app is offered when step-up lists it, which the host does only for a person who holds a device key', () => {
  const methods = ['deviceKeyApproval', 'totp', 'passkey'];
  const factors = { password: true, totp: true, passkeys: 0, recoveryCodes: true };
  assert.deepEqual(stepUpMethods(authenticated({ stepUp: { assurance: 'multiFactor', methods }, factors }), { passkeys: true }), ['password', 'totp', 'deviceKeyApproval']);
  assert.deepEqual(stepUpMethods(authenticated({ stepUp: { assurance: 'multiFactor', methods } }), { passkeys: true }), ['password', 'deviceKeyApproval']);
  assert.deepEqual(stepUpMethods(authenticated({ stepUp: { assurance: 'multiFactor', methods: ['deviceKey'] } }), { passkeys: true }), ['password'], 'a native client\'s method');
});

test('the operations send the BFF paths and bodies', async () => {
  const ok = { state: null };
  const fake = fakeClient({ '/reauthentication/password': ok, '/step-up/totp': ok, '/step-up/totp/complete': ok });
  await verifyWithPassword(fake, 'secret');
  await beginTotp(fake);
  await completeTotp(fake, '123456');
  assert.deepEqual(
    fake.calls.map((call) => [call.path, call.body]),
    [
      ['/reauthentication/password', { password: 'secret' }],
      ['/step-up/totp', {}],
      ['/step-up/totp/complete', { code: '123456' }],
    ],
  );
});

test('a provider is offered only when the product names it and the state lists it (Tasselli 0.33)', () => {
  const state = authenticated({ reauthentication: { password: false, providers: ['google', 'apple'] } });
  assert.deepEqual(stepUpProviders(state, []), [], 'the state alone lists linked providers on older hosts too');
  assert.deepEqual(stepUpProviders(state, ['microsoft', 'google', 'google']), ['google']);
  assert.deepEqual(stepUpProviders(anonymous(), ['google']), []);
  assert.deepEqual(stepUpProviders(undefined, ['google']), []);
  assert.strictEqual(providerVerificationPath('google'), '/reauthentication/external/google/begin');
});

test('the provider completion sends the BFF path with no body', async () => {
  const fake = fakeClient({ '/reauthentication/external/complete': { state: null } });
  await completeProviderVerification(fake);
  assert.deepEqual(fake.calls.map((call) => [call.path, call.body]), [['/reauthentication/external/complete', {}]]);
});

test('an account change step-up names its purpose, and a plain one sends the same calls as before', async () => {
  const client = fakeClient({ '/step-up/totp': { state: null }, '/reauthentication/password': { state: null }, '/reauthentication/external/complete': { state: null } }, authenticated());
  await beginTotp(client);
  await beginTotp(client, 'accountChange');
  await verifyWithPassword(client, 'pw');
  await verifyWithPassword(client, 'pw', 'accountChange');
  await completeProviderVerification(client);
  await completeProviderVerification(client, 'accountChange');
  assert.deepEqual(client.calls.map((call) => call.body), [{}, { purpose: 'accountChange' }, { password: 'pw' }, { password: 'pw', purpose: 'accountChange' }, {}, { purpose: 'accountChange' }]);
});

test('a held proof serves only a request of its own purpose', () => {
  const at = new Date(Date.now() + 60_000).toISOString();
  const plain = { ...authenticated(), stepUpProof: { expiresAt: at } };
  const change = { ...authenticated(), stepUpProof: { expiresAt: at, purpose: 'accountChange' } };
  assert.isTrue(holdsFreshProof(plain));
  assert.isFalse(holdsFreshProof(plain, { purpose: 'accountChange' }));
  assert.isFalse(holdsFreshProof(change));
  assert.isFalse(holdsFreshProof(change, { factor: 'primary' }));
  assert.isTrue(holdsFreshProof(change, { purpose: 'accountChange' }));
});

test('an account change refusal is read from the step-up refusal that names the purpose, and from nothing else', () => {
  const refused = (params: Record<string, string>) => ({ code: 'Bff.StepUpRequired', params: { purpose: 'accountChange', ...params } });
  assert.deepEqual(accountChangeOf(refused({ level: 'multiFactor', methods: 'totp,passkey' })), { level: 'multiFactor', methods: ['totp', 'passkey'] });
  assert.deepEqual(accountChangeOf(refused({ level: 'phishingResistant', methods: '' })), { level: 'phishingResistant', methods: [] });
  assert.deepEqual(accountChangeOf(refused({})), {});
  assert.isUndefined(accountChangeOf({ code: 'Bff.StepUpRequired' }));
  assert.isUndefined(accountChangeOf({ code: 'Authentication.AccountChangeProofRequired', params: { purpose: 'accountChange' } }));
  assert.isUndefined(accountChangeOf(undefined));
});

test('an account change request is asked only in FreshFactor mode of a person with a factor', () => {
  const accountChange = { mode: 'freshFactor', removalLevel: 'matchRemoved', maximumAgeSeconds: 300 };
  const factors = { password: true, totp: true, passkeys: 0, recoveryCodes: false };
  assert.deepEqual(accountChangeRequest(authenticated({ accountChange, factors })), { error: undefined, purpose: 'accountChange', accountChange: { level: 'multiFactor' } });
  assert.deepEqual(accountChangeRequest(authenticated({ accountChange, factors }), 'phishingResistant')?.accountChange, { level: 'phishingResistant' });
  assert.isUndefined(accountChangeRequest(authenticated({ factors })), 'Session mode');
  assert.isUndefined(accountChangeRequest(authenticated({ accountChange })), 'no factor');
  assert.deepEqual(accountChangeRequest(authenticated({ accountChange, stepUp: { assurance: 'multiFactor', methods: ['deviceKeyApproval'] } }))?.accountChange, { level: 'multiFactor' }, 'the app is a factor');
  assert.isUndefined(accountChangeRequest(anonymous()));
});


test('the second factors come first when the refusal or the state asks for more than a first factor', () => {
  const refused = (reason?: string) => ({ code: 'Bff.StepUpRequired', params: reason ? { reason } : undefined });
  const at = (assurance: string) => authenticated({ stepUp: { assurance, methods: ['totp'] } });
  assert.isTrue(secondFactorFirst(at('primary'), refused('Authentication.StepUpRequired')));
  assert.isTrue(secondFactorFirst(at('multiFactor'), refused()));
  assert.isTrue(secondFactorFirst(at('phishingResistant')));
  assert.isFalse(secondFactorFirst(at('primary'), refused()));
  assert.isFalse(secondFactorFirst(at('multiFactor'), refused('Authentication.ReauthenticationRequired')));
  assert.isFalse(secondFactorFirst(at('primary'), { code: 'Bff.Other', params: { reason: 'Authentication.StepUpRequired' } }), 'the reason of another refusal');
  assert.isFalse(secondFactorFirst(undefined, 'text'));
});
