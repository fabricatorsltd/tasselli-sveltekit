// Runs in Node and in workerd: failure text for the ceremonies.
import { assert, test } from 'vitest';
import { accessReasonMessage, ceremonyErrorMessage, errorCode, isExpiredFlow, traceOf } from './ceremony.ts';
import { createTranslate } from './messages.ts';
import { kitMessagesIt } from './messages-it.ts';

const t = createTranslate();
const ui = (known?: (error: unknown) => string | undefined) => ({ t, known: known ?? (() => undefined), errorMessage: () => t('kit.error.generic') });

test('the product wins, then the Kit words for a ceremony code, then the generic message', () => {
  const error = { code: 'Authentication.InvalidProof' };
  assert.equal(ceremonyErrorMessage(ui(() => 'Product words'), error), 'Product words');
  assert.equal(ceremonyErrorMessage(ui(), error), t('kit.error.invalid_proof'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Something.Else' }), t('kit.error.generic'));
  assert.equal(ceremonyErrorMessage(ui(), new Error('raw server text')), t('kit.error.generic'));
});

test('the codes the ceremonies produce each have a message', () => {
  for (const code of ['Authentication.InvalidCredentials', 'Authentication.AttemptsExceeded', 'Authentication.AccountBlocked', 'Authentication.FactorAlreadyExists', 'Bff.FlowExpired', 'Bff.ChallengeExpired', 'Bff.LoginExpired', 'Bff.NetworkFailure', 'Bff.OutcomeUnknown', 'Bff.ResponseInterrupted', 'Bff.OneTimeResponseAlreadyDelivered', 'Authentication.AccessDenied', 'Authentication.AccessPolicyUnavailable', 'Authentication.MfaSetupRequired', 'Authentication.MfaLoginRequired']) {
    assert.notEqual(ceremonyErrorMessage(ui(), { code }), t('kit.error.generic'), code);
  }
});

test('a tenant refusal reason has words in both languages and an unknown one has none', () => {
  const italian = { t: createTranslate(() => kitMessagesIt) };
  for (const reason of ['outsideZone', 'unknownAddress', 'rule', 'country']) {
    const english = accessReasonMessage({ t }, reason);
    assert.isString(english, reason);
    assert.notEqual(accessReasonMessage(italian, reason), english, reason);
  }
  assert.equal(accessReasonMessage({ t }, 'outsideZone'), t('kit.access.reason_outside_zone'));
  assert.isUndefined(accessReasonMessage({ t }, null));
  assert.isUndefined(accessReasonMessage({ t }, undefined));
  assert.isUndefined(accessReasonMessage({ t }, 'block'));
  assert.isUndefined(accessReasonMessage({ t }, 'constructor'));
});

test('an expired flow is recognized by its code', () => {
  assert.isTrue(isExpiredFlow({ code: 'Bff.FlowExpired' }));
  assert.isTrue(isExpiredFlow({ code: 'Bff.ChallengeExpired' }));
  assert.isFalse(isExpiredFlow({ code: 'Authentication.InvalidProof' }));
  assert.isFalse(isExpiredFlow(undefined));
});

test('code and trace id are read structurally', () => {
  assert.equal(errorCode({ code: 'A.B' }), 'A.B');
  assert.isUndefined(errorCode({ code: 3 }));
  assert.isUndefined(errorCode(null));
  assert.equal(traceOf({ traceId: 'abc' }), 'abc');
  assert.isUndefined(traceOf({ traceId: '' }));
});
