// Runs in Node and in workerd: failure text for the ceremonies.
import { assert, test } from 'vitest';
import { accessReasonMessage, ceremonyErrorMessage, errorCode, isExpiredFlow, traceOf } from './ceremony.ts';
import { kitErrorMessage, newerMessage } from './context.ts';
import { createTranslate, kitMessages } from './messages.ts';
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
  for (const code of ['Authentication.InvalidCredentials', 'Authentication.AttemptsExceeded', 'Authentication.AccountBlocked', 'Authentication.SessionLimit', 'Authentication.FactorAlreadyExists', 'Bff.FlowExpired', 'Bff.ChallengeExpired', 'Bff.LoginExpired', 'Bff.NetworkFailure', 'Bff.OutcomeUnknown', 'Bff.ResponseInterrupted', 'Bff.OneTimeResponseAlreadyDelivered', 'Authentication.AccessDenied', 'Authentication.AccessPolicyUnavailable', 'Authentication.MfaSetupRequired', 'Authentication.MfaLoginRequired', 'Bff.SessionExpired', 'Bff.SignInRequired']) {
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

test('the refusals of a file have the Kit\'s words', () => {
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.BodyIncomplete' }), t('kit.error.upload_incomplete'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.UnsupportedMediaType' }), t('kit.error.upload_type'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.UploadsBusy' }), t('kit.error.uploads_busy'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.InputTooLarge' }), t('kit.error.input_too_large'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.BindingChanged' }), t('kit.error.session_changed'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.RateLimited' }), t('kit.error.rate_limited'));
});

test('the codes of an action confirmation have the Kit\'s words, and a mismatch says how many tries are left', () => {
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.ActionConfirmationUnavailable' }), t('kit.error.action_unavailable'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.ConfirmationLoop' }), t('kit.error.confirmation_loop'));
  // The host's own refusals: a first call to a write with no action, a recovery session, a store that is down.
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionConfirmationNotConfigured' }), t('kit.error.action_unavailable'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionConfirmationUnavailable' }), t('kit.error.action_unavailable'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionChallengeExpired' }), t('kit.error.flow_expired'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionConfirmationLimit' }), t('kit.error.too_many_attempts'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionPhraseMismatch' }), t('kit.error.phrase_mismatch'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionPhraseMismatch', params: { attemptsLeft: 3 } }), 'That does not match. 3 attempts left.');
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.ActionPhraseMismatch', params: { attemptsLeft: 'x' } }), t('kit.error.phrase_mismatch'));
  assert.equal(ceremonyErrorMessage(ui(() => 'Product words'), { code: 'Authentication.ActionPhraseMismatch', params: { attemptsLeft: 3 } }), 'Product words');
});

test('the context and the ceremonies read one code table', () => {
  for (const code of ['Authentication.AccessDenied', 'Authentication.AccessPolicyUnavailable', 'Authentication.MfaSetupRequired', 'Authentication.MfaLoginRequired', 'Bff.SessionExpired', 'Bff.SignInRequired', 'Bff.ConfirmationLoop']) {
    assert.equal(kitErrorMessage(t, { code }), ceremonyErrorMessage(ui(), { code }), code);
  }
  assert.equal(kitErrorMessage(t, { code: 'Something.Else' }), undefined);
  assert.equal(kitErrorMessage(t, { code: 'Bff.StepUpRequired' }), undefined);
  assert.equal(kitErrorMessage(t, new Error('raw server text')), undefined);
  assert.equal(kitErrorMessage(t, { code: 'toString' }), undefined);
});

test('a second factor that lives in the app says to finish there, in both languages; any other reason reads as a missing factor', () => {
  const elsewhere = { code: 'Authentication.MfaSetupRequired', params: { reason: 'factorElsewhere' } };
  assert.equal(ceremonyErrorMessage(ui(), elsewhere), t('kit.error.mfa_factor_elsewhere'));
  assert.equal(kitErrorMessage(t, elsewhere), t('kit.error.mfa_factor_elsewhere'));
  assert.notEqual(kitErrorMessage(createTranslate(() => kitMessagesIt), elsewhere), t('kit.error.mfa_factor_elsewhere'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.MfaSetupRequired', params: { reason: 'other' } }), t('kit.error.mfa_setup_required'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Authentication.AccessDenied', params: { reason: 'factorElsewhere' } }), t('kit.error.access_denied'));
});

test('a session the access policy ended at refresh says why, and any other cause reads as an ended session', () => {
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.SessionExpired', params: { reason: 'Authentication.MfaLoginRequired' } }), t('kit.error.mfa_login_required'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.SessionExpired', params: { reason: 'Authentication.InvalidSession' } }), t('kit.error.session_expired'));
  assert.equal(ceremonyErrorMessage(ui(), { code: 'Bff.SessionExpired' }), t('kit.error.session_expired'));
  const italian = createTranslate(() => kitMessagesIt);
  assert.equal(kitErrorMessage(italian, { code: 'Bff.SessionExpired' }), 'La sessione è terminata. Accedi di nuovo.');
  assert.equal(kitErrorMessage(italian, { code: 'Bff.SignInRequired' }), 'Accedi per continuare.');
});

test('a removal refused for a recent factor says from when, and without a usable instant says only that it is too soon', () => {
  const at = '2026-12-19T10:00:00Z';
  const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(at));
  assert.equal(kitErrorMessage(t, { code: 'Authentication.RecentFactorCooldown', params: { availableAt: at } }), t('kit.error.recent_factor_cooldown_at', { time }));
  assert.equal(kitErrorMessage(t, { code: 'Authentication.RecentFactorCooldown', params: { availableAt: 'soon' } }), t('kit.error.recent_factor_cooldown'));
  assert.equal(kitErrorMessage(t, { code: 'Authentication.RecentFactorCooldown' }), t('kit.error.recent_factor_cooldown'));
  assert.equal(kitErrorMessage(t, { code: 'Authentication.AccountChangeProofRequired' }), t('kit.error.account_change_proof'));
  assert.notEqual(kitErrorMessage(createTranslate(() => kitMessagesIt), { code: 'Authentication.AccountChangeProofRequired' }), t('kit.error.account_change_proof'));
});


test('a long lockout says how long it lasts, and a short one says a moment', () => {
  const at = (wait: number, extra: object = {}) => ({ code: 'Authentication.AttemptsExceeded', retryAfterSeconds: Math.min(300, wait), retryAt: Date.now() + wait * 1000, ...extra });
  const said = (error: unknown) => ceremonyErrorMessage(ui(), error);
  assert.equal(said(at(900)), 'Too many attempts. Try again in 15 minutes.');
  assert.equal(said(at(3600)), 'Too many attempts. Try again in 1 hour.');
  assert.equal(said(at(3660)), 'Too many attempts. Try again in 1 hour and 1 minute.');
  assert.equal(said(at(7199)), 'Too many attempts. Try again in 2 hours.');
  assert.equal(said(at(61)), 'Too many attempts. Try again in 2 minutes.');
  assert.equal(said(at(60)), t('kit.error.too_many_attempts'));
  assert.equal(said({ code: 'Authentication.AttemptsExceeded' }), t('kit.error.too_many_attempts'));
  // A device whose clock is an hour behind: the seconds say a short wait, and a capped one is never read as shorter.
  assert.equal(said(at(20, { retryAt: Date.now() + 3_620_000 })), t('kit.error.too_many_attempts'));
  assert.equal(said(at(900, { retryAt: Date.now() - 1 })), 'Too many attempts. Try again in 5 minutes.');
  const italian = createTranslate(() => kitMessagesIt);
  assert.equal(kitErrorMessage(italian, at(900)), 'Troppi tentativi. Riprova tra 15 minuti.');
  assert.equal(kitErrorMessage(italian, at(3600)), 'Troppi tentativi. Riprova tra 1 ora.');
});

test('the words of a product for an older key win over the newer text, whatever they start from', () => {
  const own = { 'kit.error.too_many_attempts': 'Locked.', 'kit.auth.reset_text': 'Write your work address.' };
  for (const base of [{}, kitMessages, kitMessagesIt]) {
    const words = createTranslate(() => ({ ...base, ...own }));
    assert.equal(kitErrorMessage(words, { code: 'Authentication.AttemptsExceeded', retryAt: Date.now() + 900_000 }), 'Locked.');
    assert.equal(newerMessage(words, 'kit.auth.reset_text_email'), 'Write your work address.');
  }
  // The newer key worded too; and a catalog with the Kit's Italian for the older key alone.
  assert.equal(newerMessage(createTranslate(() => ({ ...own, 'kit.auth.reset_text_email': 'Your address.' })), 'kit.auth.reset_text_email'), 'Your address.');
  assert.equal(newerMessage(createTranslate(() => ({ 'kit.auth.reset_text': kitMessagesIt['kit.auth.reset_text'] })), 'kit.auth.reset_text_email'), kitMessagesIt['kit.auth.reset_text']);
  // The Italian words the rule knows are the ones shipped.
  const italian = createTranslate(() => kitMessagesIt);
  for (const key of ['kit.auth.reset_text_email', 'kit.error.too_many_attempts_wait', 'kit.email_code.too_soon_wait', 'kit.email_code.resend_wait_long'] as const) assert.equal(newerMessage(italian, key), kitMessagesIt[key]);
});

test('the words of a product win from a function source too, which writes its values into the text itself', () => {
  const locked = { code: 'Authentication.AttemptsExceeded', retryAt: Date.now() + 900_000 };
  // As a Paraglide lookup: every message is a function of its values.
  const source = (own: Record<string, (values: Record<string, unknown>) => string>) => createTranslate(() => (key, params) => own[key]?.((params ?? {}) as Record<string, unknown>));
  const newer = (values: Record<string, unknown>) => `Too many attempts. Try again in ${values.time}.`;
  assert.equal(kitErrorMessage(source({ 'kit.error.too_many_attempts': () => 'Locked.', 'kit.error.too_many_attempts_wait': newer }), locked), 'Locked.');
  assert.equal(kitErrorMessage(source({ 'kit.error.too_many_attempts_wait': newer }), locked), 'Too many attempts. Try again in 15 minutes.');
  const resend = source({ 'kit.email_code.resend_wait': (values) => `Again in ${values.seconds} s`, 'kit.email_code.resend_wait_long': (values) => `Send a new code (in ${values.time})` });
  assert.equal(newerMessage(resend, 'kit.email_code.resend_wait_long', { time: '15 minutes', seconds: 900 }), 'Again in 900 s');
});
