// Runs in Node and in workerd: the step-up method rules and the operations they call.
import { assert, test } from 'vitest';
import { anonymous, authenticated, fakeClient } from '../test/fixtures.ts';
import { beginTotp, completeTotp, stepUpMethods, verifyWithPassword } from './stepup.ts';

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

test('recovery codes and providers are not offered, and nothing is offered without a session', () => {
  const state = authenticated({ stepUp: { assurance: 'strong', methods: ['recovery'] }, reauthentication: { password: false, providers: ['google'] } });
  assert.deepEqual(stepUpMethods(state, { passkeys: true }), []);
  assert.deepEqual(stepUpMethods(anonymous(), { passkeys: true }), []);
  assert.deepEqual(stepUpMethods(undefined, { passkeys: true }), []);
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
