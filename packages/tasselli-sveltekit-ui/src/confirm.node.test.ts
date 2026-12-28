import { describe, expect, it, vi } from 'vitest';
import { activation, challengeNoticeKeys, challengeOf, confirmsActions, isAlreadyCompleted, isSkipKey, isStepUpRequired, phraseMatches, runAction, sendConfirmable, stepUpFor, type ActivationInput } from './confirm.js';
import { kitMessages } from './messages.js';
import type { ActionChallenge, CeremonyAuthState } from './ceremony.js';

const base: ActivationInput = { shiftSkip: true, typed: false, requiresStepUp: false, shiftKey: true, source: 'pointer' };

describe('activation: the shiftSkip matrix', () => {
  it('opens the dialog on a plain press, with or without shiftSkip', () => {
    expect(activation({ ...base, shiftKey: false })).toBe('open');
    expect(activation({ ...base, shiftKey: false, shiftSkip: false })).toBe('open');
    expect(activation({ ...base, shiftKey: false, source: 'keyboard' })).toBe('open');
  });

  it('ignores Shift while shiftSkip is off or unset', () => {
    expect(activation({ ...base, shiftSkip: false })).toBe('open');
    expect(activation({ ...base, shiftSkip: undefined })).toBe('open');
    expect(activation({ ...base, shiftSkip: false, source: 'keyboard' })).toBe('open');
  });

  it('runs the action on Shift+press with shiftSkip, by pointer and by keyboard', () => {
    expect(activation(base)).toBe('run');
    expect(activation({ ...base, source: 'keyboard' })).toBe('run');
    expect(activation({ ...base, pointerType: 'mouse' })).toBe('run');
    expect(activation({ ...base, pointerType: 'pen' })).toBe('run');
  });

  it('lets a step-up action win: Shift is ignored', () => {
    expect(activation({ ...base, requiresStepUp: true })).toBe('open');
    expect(activation({ ...base, requiresStepUp: true, source: 'keyboard' })).toBe('open');
  });

  it('never skips a typed confirmation', () => {
    expect(activation({ ...base, typed: true })).toBe('open');
    expect(activation({ ...base, typed: true, source: 'keyboard' })).toBe('open');
  });

  it('always shows the dialog to a touch press', () => {
    expect(activation({ ...base, pointerType: 'touch' })).toBe('open');
    expect(activation({ ...base, pointerType: 'touch', shiftKey: false })).toBe('open');
  });
});

describe('isSkipKey', () => {
  const key = (init: Partial<KeyboardEventInit>) => isSkipKey({ key: 'Enter', shiftKey: true, altKey: false, ctrlKey: false, metaKey: false, ...init });
  it('accepts Shift with Enter or Space only', () => {
    expect(key({})).toBe(true);
    expect(key({ key: ' ' })).toBe(true);
    expect(key({ key: 'a' })).toBe(false);
    expect(key({ shiftKey: false })).toBe(false);
    expect(key({ ctrlKey: true })).toBe(false);
    expect(key({ metaKey: true })).toBe(false);
    expect(key({ altKey: true })).toBe(false);
  });
});

describe('phraseMatches', () => {
  it('ignores case and surrounding spaces unless asked to be exact', () => {
    expect(phraseMatches({ phrase: 'Acme Ltd' }, '  acme ltd ')).toBe(true);
    expect(phraseMatches({ phrase: 'Acme Ltd', caseSensitive: true }, 'acme ltd')).toBe(false);
    expect(phraseMatches({ phrase: 'Acme Ltd', caseSensitive: true }, ' Acme Ltd ')).toBe(true);
    expect(phraseMatches({ phrase: 'Acme Ltd' }, 'Acme')).toBe(false);
  });

  it('never matches an empty phrase', () => {
    expect(phraseMatches({ phrase: '  ' }, '')).toBe(false);
  });

  it('compares the phrase as it is shown, without its bidi embeddings, overrides and isolates', () => {
    expect(phraseMatches({ phrase: '\u202egnp.exe', caseSensitive: true }, 'gnp.exe')).toBe(true);
    expect(phraseMatches({ phrase: 'a\u2066b\u2069', caseSensitive: true }, 'a\u202bb')).toBe(true);
    expect(phraseMatches({ phrase: '\u202e\u2069' }, '')).toBe(false);
    expect(phraseMatches({ phrase: '\u202egnp.exe' }, 'exe.png')).toBe(false);
  });

  it('leaves out what nobody sees, on both sides, and composes accents', () => {
    expect(phraseMatches({ phrase: 'Ac\u200bme\u00ad Ltd\ufeff', caseSensitive: true }, 'Acme Ltd')).toBe(true);
    expect(phraseMatches({ phrase: 'Acme', caseSensitive: true }, 'Ac\ufe0fme\u{e0100}')).toBe(true);
    expect(phraseMatches({ phrase: 'A\u17b4c\u17b5m\u2065e\ufff0\ufff8\u{e0fff}', caseSensitive: true }, 'Acme')).toBe(true);
    expect(phraseMatches({ phrase: 'Caff\u00e8', caseSensitive: true }, 'Caffe\u0300')).toBe(true);
    expect(phraseMatches({ phrase: '\u200b' }, '\u200b')).toBe(true);
    expect(phraseMatches({ phrase: '\u200b' }, 'a')).toBe(false);
    for (const none of ['\ufffe', '\uffff', '\ufdd0', '\u{1fffe}']) {
      expect(phraseMatches({ phrase: `Ac${none}me`, caseSensitive: true }, 'Acme')).toBe(true);
      expect(phraseMatches({ phrase: none }, '')).toBe(false);
    }
  });

  it('reads every space, and a run of them, as one plain space', () => {
    for (const space of ['\u00a0', '\u2007', '\u202f', '\u3000', '\t', '\u2028', '\u0085', '  ', ' \u200b\u00a0']) {
      expect(phraseMatches({ phrase: `Acme${space}Ltd`, caseSensitive: true }, 'Acme Ltd')).toBe(true);
      expect(phraseMatches({ phrase: 'Acme Ltd', caseSensitive: true }, `Acme${space}Ltd`)).toBe(true);
    }
    expect(phraseMatches({ phrase: 'Acme\u00a0Ltd' }, 'AcmeLtd')).toBe(false);
    expect(phraseMatches({ phrase: '\u00a0' }, '')).toBe(false);
    expect(phraseMatches({ phrase: '\u200b\u0085' }, '\u200b')).toBe(true);
  });
});

describe('isStepUpRequired', () => {
  it('recognizes the BFF step-up code structurally', () => {
    expect(isStepUpRequired({ code: 'Bff.StepUpRequired', status: 409 })).toBe(true);
    expect(isStepUpRequired(Object.assign(new Error('x'), { code: 'Bff.StepUpRequired' }))).toBe(true);
    expect(isStepUpRequired({ code: 'Bff.MfaLoginRequired' })).toBe(false);
    expect(isStepUpRequired({ code: 'Authentication.StepUpRequired' })).toBe(false);
    expect(isStepUpRequired(null)).toBe(false);
    expect(isStepUpRequired('Bff.StepUpRequired')).toBe(false);
  });
});

describe('runAction', () => {
  const refusal = { code: 'Bff.StepUpRequired' };

  it('reports the value of a successful action', async () => {
    expect(await runAction(async () => 7)).toEqual({ status: 'done', value: 7 });
  });

  it('reports an ordinary failure without asking for a step-up', async () => {
    const stepUp = vi.fn();
    const boom = new Error('boom');
    expect(await runAction(() => Promise.reject(boom), { stepUp })).toEqual({ status: 'failed', error: boom, stepUp: false });
    expect(stepUp).not.toHaveBeenCalled();
  });

  it('reports a step-up refusal nobody can handle, so it is never silent', async () => {
    expect(await runAction(() => Promise.reject(refusal))).toEqual({ status: 'failed', error: refusal, stepUp: true });
  });

  it('hands a refusal to the handler and runs the action again once when it verified', async () => {
    const action = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValueOnce('ok');
    const stepUp = vi.fn().mockResolvedValue(true);
    expect(await runAction(action, { stepUp })).toEqual({ status: 'done', value: 'ok' });
    expect(stepUp).toHaveBeenCalledWith({ error: refusal });
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('does not loop: a second refusal is reported', async () => {
    const action = vi.fn().mockRejectedValue(refusal);
    const stepUp = vi.fn().mockResolvedValue(true);
    expect(await runAction(action, { stepUp })).toEqual({ status: 'failed', error: refusal, stepUp: true });
    expect(action).toHaveBeenCalledTimes(2);
    expect(stepUp).toHaveBeenCalledTimes(1);
  });

  it.each([false, undefined])('reports the refusal when the person did not verify (%s)', async (answer) => {
    const action = vi.fn().mockRejectedValue(refusal);
    expect(await runAction(action, { stepUp: () => answer })).toEqual({ status: 'failed', error: refusal, stepUp: true });
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('reports a failing handler as an ordinary failure', async () => {
    const broken = new Error('dialog failed');
    expect(await runAction(() => Promise.reject(refusal), { stepUp: () => Promise.reject(broken) })).toEqual({ status: 'failed', error: broken, stepUp: false });
  });

  it('accepts a product predicate for its own refusal', async () => {
    const own = { kind: 'needs-recent-login' };
    const stepUp = vi.fn().mockResolvedValue(false);
    await runAction(() => Promise.reject(own), { isStepUp: (error) => (error as { kind?: string }).kind === 'needs-recent-login', stepUp });
    expect(stepUp).toHaveBeenCalled();
  });

  it('catches a synchronous throw', async () => {
    const boom = new Error('sync');
    expect(await runAction(() => { throw boom; })).toEqual({ status: 'failed', error: boom, stepUp: false });
  });
});

const held: ActionChallenge = {
  originalRequestId: 'r'.repeat(24),
  action: 'project.delete',
  reason: 'required',
  resource: { kind: 'project', displayName: 'Billing API' },
  count: 1,
  phrase: null,
  assurance: { level: 'multiFactor', maximumAgeSeconds: 300 },
  methods: ['totp'],
  attemptsLeft: 5,
  expiresAt: '2026-12-04T10:05:00.000Z',
};
const coded = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(code), { code, ...extra });

describe('action confirmation helpers', () => {
  it('reads a challenge only from the BFF\'s own code, and an already completed write from its code', () => {
    expect(challengeOf(coded('Bff.ActionConfirmationRequired', { challenge: held }))).toBe(held);
    expect(challengeOf(coded('Bff.ActionConfirmationRequired'))).toBeUndefined();
    expect(challengeOf(coded('Bff.ActionConfirmationRequired', { challenge: 'x' }))).toBeUndefined();
    expect(challengeOf(coded('Orders.Locked', { challenge: held }))).toBeUndefined();
    expect(challengeOf('Bff.ActionConfirmationRequired')).toBeUndefined();
    expect(isAlreadyCompleted(coded('Bff.ActionAlreadyCompleted'))).toBe(true);
    expect(isAlreadyCompleted(coded('Authentication.ActionAlreadyCompleted'))).toBe(false);
  });

  it('sorts a send into done, completed, a challenge or a failure', async () => {
    expect(await sendConfirmable(async () => 'v')).toEqual({ status: 'done', value: 'v' });
    expect(await sendConfirmable(() => Promise.reject(coded('Bff.ActionAlreadyCompleted')))).toEqual({ status: 'completed' });
    expect(await sendConfirmable(() => Promise.reject(coded('Bff.ActionConfirmationRequired', { challenge: held })))).toEqual({ status: 'challenge', challenge: held });
    const refusal = coded('Bff.ConfirmationLoop');
    expect(await sendConfirmable(() => Promise.reject(refusal))).toEqual({ status: 'failed', error: refusal });
    // A challenge code with no challenge is a failure to show, not something to confirm.
    const bare = coded('Bff.ActionConfirmationRequired');
    expect(await sendConfirmable(() => Promise.reject(bare))).toEqual({ status: 'failed', error: bare });
  });

  it('reads the capability from the state\'s features, and only an authenticated state has them', () => {
    const state = (features?: { actionConfirmation: boolean }) => ({ status: 'authenticated', csrf: 'c', identity: { features } }) as unknown as CeremonyAuthState;
    expect(confirmsActions(state({ actionConfirmation: true }))).toBe(true);
    expect(confirmsActions(state({ actionConfirmation: false }))).toBe(false);
    expect(confirmsActions(state())).toBe(false);
    expect(confirmsActions({ status: 'anonymous', csrf: 'c' })).toBe(false);
    expect(confirmsActions(undefined)).toBe(false);
  });

  it('limits a step-up request to the challenge\'s methods only when it asks for an assurance, and names what it resumes', () => {
    expect(stepUpFor(held, undefined)).toEqual({ methods: ['totp'] });
    expect(stepUpFor({ ...held, assurance: null }, undefined)).toEqual({});
    expect(stepUpFor({ ...held, methods: [] }, undefined)).toEqual({});
    expect(stepUpFor(held, { operation: '/projects/delete/resume' })).toEqual({ methods: ['totp'], resume: { kind: 'action', operation: '/projects/delete/resume', originalRequestId: held.originalRequestId } });
    expect(stepUpFor(held, { operation: '/projects/delete/resume', key: 'row-1' }).resume).toEqual({ kind: 'action', operation: '/projects/delete/resume', originalRequestId: held.originalRequestId, key: 'row-1' });
  });

  it('names the write of the challenge when an approval in the app can confirm it', () => {
    const challenge = { ...held, methods: ['deviceKeyApproval', 'totp'] as const };
    expect(stepUpFor(challenge, undefined)).toEqual({ methods: ['deviceKeyApproval', 'totp'], originalRequestId: held.originalRequestId });
  });

  it('has a notice for every reason after the first, in the catalog', () => {
    expect(Object.keys(challengeNoticeKeys).sort()).toEqual(['changed', 'expired', 'stale']);
    for (const key of Object.values(challengeNoticeKeys)) expect(kitMessages[key]).toBeTruthy();
  });
});
