// Node-only (Vitest features the Workers shim lacks). The flow of a confirmation with no DOM and no Svelte: the test plays
// the component, which owns `open` and tells the store when the dialog opened or closed.
import { describe, expect, it, vi } from 'vitest';
import { authenticated, failure, fakeClient } from '../../test/fixtures.js';
import type { CeremonyAnswer, CeremonyAuthState } from '../ceremony.js';
import { createTranslate } from '../messages.js';
import { createConfirmation, type ConfirmationHost } from './confirmation.js';

const verify = '/action-confirmations/verify';
const refusal = () => failure('Bff.StepUpRequired', { status: 409 });
const challenged = (reason = 'required') =>
  failure('Bff.ActionConfirmationRequired', {
    status: 403,
    challenge: { originalRequestId: 'r1', action: 'project.delete', reason, resource: { kind: 'project', displayName: 'Acme' }, count: 1, phrase: null, assurance: null, methods: [], attemptsLeft: 5, expiresAt: '2026-12-04T10:05:00.000Z' },
  });
const capable = authenticated({ features: { actionConfirmation: true } });

// A promise the test settles.
function later<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => ((resolve = done), (reject = fail)));
  return { promise, resolve, reject };
}
const settled = () => new Promise((resolve) => setTimeout(resolve));

function dialog(props: Partial<Omit<ConfirmationHost, 'open'>> = {}) {
  let open = false;
  const host = {
    t: createTranslate(),
    question: 'A',
    action: async () => 'done',
    typed: undefined,
    confirmable: false,
    resume: undefined,
    resumeKey: undefined,
    verify,
    client: undefined,
    stepUp: undefined,
    isStepUp: undefined,
    onDone: vi.fn(),
    onError: vi.fn(),
    shown: vi.fn(),
    ...props,
    get open() {
      return open;
    },
    set open(value: boolean) {
      if (open === value) return;
      open = value;
      if (value) store.opened();
      else store.closed();
    },
  };
  const store = createConfirmation(host);
  return { host, store };
}

// A confirmable dialog with its challenge on screen.
async function challengeShown(props: Partial<Omit<ConfirmationHost, 'open'>> & { action: ConfirmationHost['action'] }) {
  const made = dialog({ confirmable: true, client: fakeClient({ [verify]: { state: null } }, capable), ...props });
  made.store.begin();
  await vi.waitFor(() => expect(made.store.current()).toMatchObject({ mode: 'challenge', pending: false }));
  return made;
}

describe('a held write never runs twice', () => {
  it('runs the action once for two confirmations, and once for a skip repeated', async () => {
    const action = vi.fn(() => new Promise(() => {}));
    const { store } = dialog({ action });
    store.begin();
    store.confirm();
    store.confirm();
    store.skip();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('verifies a challenge and sends its write once for two confirmations', async () => {
    const client = fakeClient({ [verify]: { state: null } }, capable);
    const action = vi.fn().mockRejectedValueOnce(challenged()).mockResolvedValue('deleted');
    const { host, store } = await challengeShown({ action, client });
    store.confirm();
    store.confirm();
    await vi.waitFor(() => expect(host.onDone).toHaveBeenCalledWith('deleted'));
    await settled();
    expect(client.count(verify)).toBe(1);
    expect(action).toHaveBeenCalledTimes(2);
    expect(host.onDone).toHaveBeenCalledTimes(1);
  });
});

describe('Confirm once nothing can be confirmed', () => {
  // The phrase field stays on the page then, and Enter in it is a Confirm.
  it('runs nothing without a client', async () => {
    const action = vi.fn(async () => 'done');
    const { host, store } = dialog({ action, confirmable: true, typed: { phrase: 'Acme' } });
    store.begin();
    expect(store.current().mode).toBe('failed');
    store.type('Acme');
    store.confirm();
    await settled();
    expect(action).not.toHaveBeenCalled();
    expect(host.open).toBe(true);
  });

  it('does not send a verified write again when its answer was lost', async () => {
    const action = vi.fn().mockRejectedValueOnce(challenged()).mockRejectedValueOnce(failure('Bff.NetworkFailure', { status: 0 })).mockResolvedValue('deleted');
    const { store } = await challengeShown({ action, typed: { phrase: 'Acme' } });
    store.confirm();
    await vi.waitFor(() => expect(store.current()).toMatchObject({ mode: 'failed', pending: false }));
    store.type('Acme');
    store.confirm();
    await settled();
    expect(action).toHaveBeenCalledTimes(2);
  });
});

describe('a held write never runs for a question that changed', () => {
  it('asks again when the question changed before Confirm', async () => {
    const action = vi.fn(async () => 'done');
    const { host, store } = dialog({ action });
    store.begin();
    host.question = 'B';
    store.confirm();
    await settled();
    expect(action).not.toHaveBeenCalled();
    expect(store.current()).toMatchObject({ moved: true, pending: false });
    store.confirm();
    await vi.waitFor(() => expect(action).toHaveBeenCalledTimes(1));
  });

  it.each(['the dialog', 'a skip'])('asks again when it changed during a step-up, from %s', async (from) => {
    const verified = later<boolean>();
    const action = vi.fn().mockRejectedValueOnce(refusal()).mockResolvedValue('done');
    const { host, store } = dialog({ action, stepUp: () => verified.promise });
    if (from === 'a skip') store.skip();
    else {
      store.begin();
      store.confirm();
    }
    await settled();
    host.question = 'B';
    verified.resolve(true);
    await settled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(host.open).toBe(true);
    expect(store.current()).toMatchObject({ moved: true, pending: false, phrase: '' });
  });
});

describe('a held write never runs after the dialog closed', () => {
  it.each(['closed', 'closed and opened again', 'gone from the page'])('runs nothing when it is %s during a step-up', async (how) => {
    const verified = later<boolean>();
    const action = vi.fn().mockRejectedValueOnce(refusal()).mockResolvedValue('done');
    const { host, store } = dialog({ action, stepUp: () => verified.promise });
    store.begin();
    store.confirm();
    await settled();
    if (how === 'gone from the page') store.destroy();
    else host.open = false;
    if (how === 'closed and opened again') host.open = true;
    verified.resolve(true);
    await settled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(host.onDone).not.toHaveBeenCalled();
    expect(store.current().pending).toBe(false);
  });

  it('asks the host for no challenge when it closed while the capability was read', async () => {
    const state = later<CeremonyAuthState>();
    const action = vi.fn(async () => 'deleted');
    const { host, store } = dialog({ action, confirmable: true, client: { ...fakeClient(), state: () => state.promise } });
    store.begin();
    host.open = false;
    state.resolve(capable);
    await settled();
    expect(action).not.toHaveBeenCalled();
    expect(store.current()).toMatchObject({ mode: 'classic', pending: false });
  });

  it('sends no write when it closed while the challenge was verified', async () => {
    const verified = later<CeremonyAnswer>();
    const action = vi.fn().mockRejectedValueOnce(challenged()).mockResolvedValue('deleted');
    const { host, store } = await challengeShown({ action, client: fakeClient({ [verify]: () => verified.promise }, capable) });
    store.confirm();
    host.open = false;
    verified.resolve({ state: null } as CeremonyAnswer);
    await settled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(host.onDone).not.toHaveBeenCalled();
    expect(store.current()).toMatchObject({ mode: 'classic', pending: false });
  });

  it('verifies and sends nothing when it closed during the step-up of a challenge', async () => {
    const stepped = later<boolean>();
    const client = fakeClient({ [verify]: () => Promise.reject(refusal()) }, capable);
    const action = vi.fn().mockRejectedValueOnce(challenged()).mockResolvedValue('deleted');
    const { host, store } = await challengeShown({ action, client, stepUp: () => stepped.promise });
    store.confirm();
    await settled();
    host.open = false;
    stepped.resolve(true);
    await settled();
    expect(client.count(verify)).toBe(1);
    expect(action).toHaveBeenCalledTimes(1);
    expect(store.current()).toMatchObject({ mode: 'classic', pending: false, failure: undefined });
  });

  it('asks for no fresh challenge when the held one expired after it closed', async () => {
    const verified = later<CeremonyAnswer>();
    const action = vi.fn().mockRejectedValue(challenged());
    const { host, store } = await challengeShown({ action, client: fakeClient({ [verify]: () => verified.promise }, capable) });
    store.confirm();
    host.open = false;
    verified.reject(failure('Bff.ChallengeExpired', { status: 409 }));
    await settled();
    expect(action).toHaveBeenCalledTimes(1);
    expect(store.current()).toMatchObject({ mode: 'classic', pending: false });
  });
});

describe('back from a provider', () => {
  it('sends the held write only while the dialog it opened is open', async () => {
    for (const stays of [true, false]) {
      const back = { provider: 'google', session: 's1', resume: { kind: 'action', operation: '/delete/resume', originalRequestId: 'r1' }, expiresAt: Date.now() + 60_000 };
      vi.stubGlobal('sessionStorage', { getItem: () => JSON.stringify(back), removeItem: () => {} });
      const completed = later<CeremonyAnswer>();
      const client = fakeClient({ '/reauthentication/external/complete': () => completed.promise, '/delete/resume': () => Promise.reject(challenged()) }, capable);
      const action = vi.fn(async () => 'deleted');
      const { host, store } = dialog({ action, confirmable: true, client, resume: '/delete/resume' });
      const returned = store.returned();
      await settled();
      expect(host.open).toBe(true);
      if (!stays) host.open = false;
      completed.resolve({ state: null } as CeremonyAnswer);
      await returned;
      vi.unstubAllGlobals();
      expect(client.count('/delete/resume')).toBe(stays ? 1 : 0);
      expect(action).not.toHaveBeenCalled();
      expect(store.current()).toMatchObject({ mode: stays ? 'challenge' : 'classic', pending: false });
    }
  });
});

describe('an answer that arrives after the dialog closed', () => {
  it('reports a write that was already sent, and leaves the next opening alone', async () => {
    const sent = later<unknown>();
    const next = later<unknown>();
    const action = vi.fn().mockRejectedValueOnce(challenged()).mockReturnValueOnce(sent.promise).mockReturnValueOnce(next.promise);
    const { host, store } = await challengeShown({ action });
    store.confirm();
    await settled();
    host.open = false;
    host.open = true;
    await settled();
    expect(action).toHaveBeenCalledTimes(3);
    sent.resolve('deleted');
    await settled();
    expect(host.onDone).toHaveBeenCalledWith('deleted');
    expect(host.open).toBe(true);
    expect(store.current()).toMatchObject({ mode: 'asking', pending: true });
    next.reject(challenged());
    await settled();
    expect(store.current()).toMatchObject({ mode: 'challenge', pending: false });
  });

  it('keeps an opening waiting when a classic run of an earlier one ends', async () => {
    const sent = later<unknown>();
    const state = later<CeremonyAuthState>();
    const client = { ...fakeClient(), state: vi.fn().mockResolvedValueOnce(authenticated()).mockReturnValueOnce(state.promise) };
    const action = vi.fn(() => sent.promise);
    const { host, store } = dialog({ action, confirmable: true, client });
    store.begin();
    await settled();
    store.confirm();
    host.open = false;
    host.open = true;
    sent.resolve('done');
    await settled();
    expect(store.current()).toMatchObject({ mode: 'asking', pending: true });
    store.confirm();
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('reports a failure of it, and shows no challenge of it', async () => {
    const lost = failure('Bff.NetworkFailure', { status: 0 });
    for (const [answer, told] of [[lost, 1], [challenged('changed'), 0]] as const) {
      const sent = later<unknown>();
      const { host, store } = await challengeShown({ action: vi.fn().mockRejectedValueOnce(challenged()).mockReturnValueOnce(sent.promise) });
      vi.mocked(host.shown).mockClear();
      store.confirm();
      await settled();
      host.open = false;
      sent.reject(answer);
      await settled();
      expect(host.onError).toHaveBeenCalledTimes(told);
      expect(host.shown).not.toHaveBeenCalled();
      expect(store.current()).toMatchObject({ mode: 'classic', pending: false, failure: undefined, challenge: undefined });
    }
  });
});

it('tells its listeners each change until they stop', () => {
  const { store } = dialog({ typed: { phrase: 'Acme' } });
  const heard: string[] = [];
  const stop = store.subscribe((state) => heard.push(state.phrase));
  store.type('Ac');
  stop();
  store.type('Acme');
  expect(heard).toEqual(['Ac']);
  expect(store.current().phrase).toBe('Acme');
});
