import { ceremonyErrorMessage, errorCode, reauthenticationRefusal, type ActionChallenge, type CeremonyClient } from '../ceremony.js';
import type { Translate } from '../messages.js';
import { completeProviderVerification, hasProviderReturn, takeProviderReturn } from '../stepup.js';
import { challengeNoticeKeys, confirmsActions, phraseMatches, runAction, sendConfirmable, stepUpFor, type ActionCall, type ConfirmableOutcome, type TypedConfirmation } from './confirm.js';
import type { StepUpHandler, UiContext } from './context.js';

// The state of one confirmation dialog, without a framework: what it asks, what runs and what a late answer may still do.
// The component draws it and keeps the focus, the keyboard, the pointer and the announcements.

export interface ConfirmationState {
  /**
   * The confirmable flow: `asking` while the capability is read and the action runs, `challenge` while the host's
   * challenge waits for the person, `failed` when nothing can be confirmed, `classic` as for any other dialog.
   */
  readonly mode: 'classic' | 'asking' | 'challenge' | 'failed';
  readonly pending: boolean;
  readonly failure: { readonly error: unknown } | undefined;
  /** What the person typed. */
  readonly phrase: string;
  /** What the dialog asks changed while the person verified: nothing ran, and they are asked again. */
  readonly moved: boolean;
  readonly challenge: ActionChallenge | undefined;
  /** Why a fresh challenge came, in words. */
  readonly notice: string;
}

/** What the component supplies. Pass getters over its props: each is read when it is needed, never kept. */
export interface ConfirmationHost {
  readonly t: Translate;
  /** The dialog's open state is the component's own: the store reads it and sets it. */
  open: boolean;
  /**
   * What the person is asked about, as text to compare. The action reads the page when it runs, so it runs only for what the
   * dialog opened with, also after a step-up.
   */
  readonly question: string;
  readonly action: (call?: ActionCall) => unknown | Promise<unknown>;
  readonly typed: TypedConfirmation | undefined;
  readonly confirmable: boolean;
  readonly resume: string | undefined;
  readonly resumeKey: string | undefined;
  /** The operation that verifies a challenge. */
  readonly verify: string;
  readonly client: CeremonyClient | undefined;
  readonly stepUp: StepUpHandler | undefined;
  readonly isStepUp: ((error: unknown) => boolean) | undefined;
  readonly onDone: ((value: unknown) => void) | undefined;
  readonly onError: ((error: unknown) => void) | undefined;
  /** The dialog shows a challenge, or a failure that took Confirm away: the moment to move the focus. */
  shown(what: 'challenge' | 'failed'): void;
}

export interface Confirmation {
  current(): ConfirmationState;
  /** Calls `listener` after each change; answers the function that stops listening. */
  subscribe(listener: (state: ConfirmationState) => void): () => void;
  /** A press or a call opens the dialog. */
  begin(): void;
  /** The person typed in the phrase field. */
  type(phrase: string): void;
  /** Runs the action at once, without the dialog. */
  skip(): void;
  /** Confirm: runs the action, or verifies the challenge and sends the write again. Nothing while the phrase is missing, or when nothing can be confirmed. */
  confirm(): void;
  /** The dialog is open, however it was opened. A confirmable one asks the action for its challenge, once for each opening. */
  opened(): void;
  /** The dialog is closed, however it was closed: back to the classic state. */
  closed(): void;
  /** The page is here: takes back a provider verification this dialog began. */
  returned(): Promise<void>;
  /** The dialog left the page. */
  destroy(): void;
}

/** Whether what the person typed is enough to confirm: the challenge's phrase, else the dialog's own. */
export function phraseGiven({ mode, challenge, phrase }: ConfirmationState, typed: TypedConfirmation | undefined): boolean {
  if (mode === 'challenge') return !challenge?.phrase || phraseMatches({ phrase: challenge.phrase.text, caseSensitive: challenge.phrase.caseSensitive }, phrase);
  return !typed || phraseMatches(typed, phrase);
}

/** The text of the failure, or of the question that changed. */
export function confirmationError(ui: Pick<UiContext, 't' | 'known' | 'errorMessage'>, { moved, failure }: ConfirmationState): string {
  return moved ? ui.t(challengeNoticeKeys.changed) : failure ? ceremonyErrorMessage(ui, failure.error) : '';
}

export function createConfirmation(host: ConfirmationHost): Confirmation {
  let state: ConfirmationState = { mode: 'classic', pending: false, failure: undefined, phrase: '', moved: false, challenge: undefined, notice: '' };
  const listeners = new Set<(state: ConfirmationState) => void>();
  // Counts the closings, so a verification that outlives its opening runs nothing.
  let closings = 0;
  // Counts what was started: only the last start says when the dialog stops waiting.
  let starts = 0;
  // Set once the page came back from a provider verification: it has no body of its own to send, so the BFF's held write
  // is sent again by `resume`, under the request id of the first send.
  let resumedFrom: string | undefined;
  let asked = false;
  let destroyed = false;
  // The question the dialog opened with.
  let question: string | undefined;

  function set(next: Partial<ConfirmationState>) {
    state = { ...state, ...next };
    for (const listener of [...listeners]) listener(state);
  }

  // One run of the flow. `over`: its dialog closed or left the page, so it sends nothing more and draws nothing.
  function start() {
    const opening = closings;
    const mine = ++starts;
    return {
      over: () => destroyed || closings !== opening,
      end: () => {
        if (mine === starts) set({ pending: false });
      },
    };
  }

  // Something else is here now: nothing runs, and the person is asked about that.
  function askAgain() {
    set({ failure: undefined, phrase: '', moved: true });
    question = host.question;
    host.open = true;
  }

  async function execute(fromDialog: boolean) {
    if (state.pending) return;
    const asked = host.question;
    if (fromDialog && question !== undefined && question !== asked) return askAgain();
    set({ pending: true, failure: undefined, moved: false });
    const running = start();
    const opening = closings;
    let changed = false;
    let closed = false;
    const handler = host.stepUp;
    // The action runs again after a step-up only for what the person confirmed, in the dialog they confirmed it in: one that
    // left the page meanwhile, with its row or with a navigation, asks for nothing any more.
    const again: StepUpHandler | undefined =
      handler &&
      (async (request) => {
        const verified = await handler(request);
        if (verified !== true) return verified;
        closed = destroyed || (fromDialog && closings !== opening);
        changed = !closed && host.question !== asked;
        return !closed && !changed;
      });
    // A classic call passes no argument: it is the write the page sends after its own confirmation.
    const run = () => {
      const { action } = host;
      return action();
    };
    const outcome = await runAction(run, { isStepUp: host.isStepUp, stepUp: again });
    running.end();
    if (closed) return;
    if (changed) return askAgain();
    // The dialog was closed and opened again while this ran: what is on screen now is another question.
    const reopened = host.open && closings !== opening;
    if (outcome.status === 'done') {
      if (!reopened) host.open = false;
      const { onDone } = host;
      onDone?.(outcome.value);
      return;
    }
    const { onError } = host;
    const handled = !outcome.stepUp && onError !== undefined;
    if (handled) onError(outcome.error);
    // The person sees what happened: inside the open dialog, or in the dialog this opens after a skip.
    if (!reopened && (fromDialog || !handled)) {
      set({ failure: { error: outcome.error } });
      host.open = true;
    }
  }

  // What a confirmable send came to, for the open dialog.
  function settle(outcome: ConfirmableOutcome, running: ReturnType<typeof start>, reason?: string) {
    if (destroyed) return;
    running.end();
    if (running.over()) {
      // The write was on its way when the dialog closed: the page hears what it came to, and the dialog stays as it is.
      const { onDone, onError } = host;
      if (outcome.status === 'done' || outcome.status === 'completed') onDone?.(outcome.status === 'done' ? outcome.value : undefined);
      else if (outcome.status === 'failed') onError?.(outcome.error);
      return;
    }
    if (outcome.status === 'done' || outcome.status === 'completed') {
      host.open = false;
      const { onDone } = host;
      onDone?.(outcome.status === 'done' ? outcome.value : undefined);
      return;
    }
    if (outcome.status === 'challenge') {
      const shown = outcome.challenge.reason;
      set({ challenge: outcome.challenge, mode: 'challenge', notice: shown === 'required' ? (reason ?? '') : host.t(challengeNoticeKeys[shown]), failure: undefined, phrase: '' });
      host.shown('challenge');
      return;
    }
    set({ mode: 'failed', failure: { error: outcome.error } });
    const { onError } = host;
    onError?.(outcome.error);
    host.shown('failed');
  }

  const send = () => {
    const { action, client, resume } = host;
    return resumedFrom !== undefined && resume !== undefined ? client!.operation(resume, { originalRequestId: resumedFrom }) : action({ confirmable: true });
  };

  // Opened in confirmable mode: the capability is read from the checked state, then the action runs for its challenge.
  async function ask(reason?: string) {
    set({ pending: true, failure: undefined, challenge: undefined, notice: '', mode: 'asking' });
    const running = start();
    const { client } = host;
    // Without a client the host's capability cannot be read, and a quiet classic dialog would hide that the host's
    // challenge is never used: the dialog fails as a ceremony component without a client does, and nothing is sent.
    if (!client) {
      settle({ status: 'failed', error: new TypeError('ConfirmDialog with confirmable needs a client: pass `client` or give the UiProvider one.') }, running);
      return;
    }
    if (resumedFrom === undefined) {
      let can = false;
      try {
        can = confirmsActions(await client.state());
      } catch (error) {
        if (running.over()) return running.end();
        set({ pending: false, mode: 'classic', failure: { error } });
        return;
      }
      if (running.over()) return running.end();
      if (!can) {
        // An older host, or one without the guard: the classic dialog, so no write goes out before a confirmation.
        set({ pending: false, mode: 'classic' });
        return;
      }
    }
    settle(await sendConfirmable(send), running, reason);
  }

  // Confirm in a challenge: verify it (a step-up refusal goes to the handler, limited to the methods that meet the
  // assurance), then send the write again for its ticket.
  async function confirmChallenge() {
    const { challenge: current } = state;
    const { client } = host;
    if (state.pending || !current || !client) return;
    set({ pending: true, failure: undefined });
    const running = start();
    const handler = host.stepUp;
    const wrapped: StepUpHandler | undefined =
      handler &&
      (async (request) => {
        const verified = await handler({ ...request, ...stepUpFor(current, host.resume === undefined ? undefined : { operation: host.resume, key: host.resumeKey }) });
        return verified === true && !running.over();
      });
    const verified = await runAction(() => client.operation(host.verify, { originalRequestId: current.originalRequestId, ...(current.phrase ? { phrase: state.phrase } : {}) }), { isStepUp: host.isStepUp, stepUp: wrapped });
    if (running.over()) return running.end();
    if (verified.status === 'failed') {
      const code = errorCode(verified.error);
      // The challenge ended (expired, locked, another binding): the person starts over with a fresh one.
      if (code === 'Authentication.ActionChallengeExpired' || code === 'Bff.ChallengeExpired') {
        resumedFrom = undefined;
        await ask(host.t(challengeNoticeKeys.expired));
        return;
      }
      set({ pending: false, failure: { error: verified.stepUp ? Object.assign(new Error('step-up'), { code: 'Bff.StepUpRequired' }) : verified.error } });
      if (code === 'Authentication.ActionPhraseMismatch') {
        const left = (verified.error as { params?: Record<string, unknown> }).params?.attemptsLeft;
        if (typeof left === 'number') set({ challenge: { ...current, attemptsLeft: left } });
      }
      return;
    }
    settle(await sendConfirmable(send), running);
  }

  return {
    current: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    begin() {
      set({ failure: undefined, moved: false, phrase: '' });
      host.open = true;
    },
    type: (phrase) => set({ phrase }),
    skip: () => void execute(false),
    confirm() {
      if (state.mode === 'failed' || !phraseGiven(state, host.typed)) return;
      if (state.mode === 'challenge') void confirmChallenge();
      else void execute(true);
    },
    opened() {
      question ??= host.question;
      if (!host.confirmable || asked) return;
      asked = true;
      void ask();
    },
    closed() {
      closings += 1;
      asked = false;
      question = undefined;
      resumedFrom = undefined;
      // What was typed and what failed belong to this opening, however it closed and however the next one starts.
      set({ phrase: '', failure: undefined, mode: 'classic', challenge: undefined, notice: '', moved: false });
    },
    // The BFF turns the provider's answer into a held proof, and the held write is sent again for a fresh challenge, which
    // the person confirms with that proof in hand.
    async returned() {
      const { client, confirmable, resume } = host;
      if (!confirmable || resume === undefined || !client) return;
      const mine = (back: Readonly<Record<string, string>>) => back.kind === 'action' && back.operation === host.resume && back.key === host.resumeKey;
      if (!hasProviderReturn('resume', mine)) return;
      let signedIn;
      try {
        signedIn = await client.state();
      } catch {
        return;
      }
      if (destroyed) return;
      const back = takeProviderReturn(signedIn.status === 'authenticated' ? signedIn.identity.session.id : undefined, 'resume', mine);
      if (!back?.resume) return;
      asked = true;
      resumedFrom = back.resume.originalRequestId;
      set({ mode: 'asking', pending: true });
      host.open = true;
      const running = start();
      // The provider refused (or the person cancelled there): its own code, and nothing to resume.
      const refused = reauthenticationRefusal(signedIn);
      if (refused) {
        settle({ status: 'failed', error: refused }, running);
        return;
      }
      try {
        await completeProviderVerification(client);
      } catch (error) {
        settle({ status: 'failed', error }, running);
        return;
      }
      if (running.over()) return running.end();
      settle(await sendConfirmable(send), running);
    },
    destroy() {
      destroyed = true;
    },
  };
}
