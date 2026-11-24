import { describe, expect, it, vi } from 'vitest';
import { activation, isSkipKey, isStepUpRequired, phraseMatches, runAction, type ActivationInput } from './confirm.js';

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
