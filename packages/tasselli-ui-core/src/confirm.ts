import { isStepUpRequired, type StepUpHandler } from './context.js';
import type { ActionChallenge, CeremonyAuthState } from './ceremony.js';

export { isStepUpRequired, stepUpRequiredCode } from './context.js';
export { challengeNoticeKeys } from './wording.js';

// The rules of a confirmation that no framework changes: what a press does, whether the phrase matches, how an action runs
// around a step-up and what the answer to a confirmable write means.

/** A confirmation the person completes by typing a name or phrase. It always opens the dialog. */
export interface TypedConfirmation {
  /** What must be typed, for example the name of the thing being deleted. */
  phrase: string;
  /** Label of the input. Default: the catalog message `kit.confirm.typed_label` with the phrase. */
  label?: string;
  /** Default false: `Delete` and `delete` both match unless this is true. Surrounding spaces never matter. */
  caseSensitive?: boolean;
}

/**
 * What `action` is called with in confirmable mode: `confirmable: true` asks the BFF for the first send of a confirmable
 * write. Pass it to the operation (`client.operation(path, body, { confirmable })`, or spread the whole call). A classic
 * call, with no capability or without `confirmable`, passes no argument.
 */
export interface ActionCall {
  confirmable?: true;
}

/** The BFF operation that verifies an action confirmation, as the Kit's `actionConfirmation()` entry serves it. */
export const actionConfirmationVerifyPath = '/action-confirmations/verify';

export type ActivationSource = 'pointer' | 'keyboard';

export interface ActivationInput {
  shiftSkip: boolean | undefined;
  typed: boolean;
  requiresStepUp: boolean | undefined;
  shiftKey: boolean;
  source: ActivationSource;
  /** `pointerType` of the pointerdown before a click; `touch` always opens the dialog. */
  pointerType?: string | undefined;
}

/**
 * What a press on the trigger does. Only Shift with `shiftSkip` on runs the action at once; a typed confirmation, a
 * step-up action and a touch always open the dialog.
 */
export function activation({ shiftSkip, typed, requiresStepUp, shiftKey, source, pointerType }: ActivationInput): 'open' | 'run' {
  if (typed || requiresStepUp || shiftSkip !== true || !shiftKey) return 'open';
  if (source === 'pointer' && pointerType === 'touch') return 'open';
  return 'run';
}

/** Shift with Enter or Space, and no other modifier: the keyboard form of a skip. */
export function isSkipKey(event: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>): boolean {
  return event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'Enter' || event.key === ' ');
}

// What nobody sees: format characters (soft hyphen, zero-width and bidirectional ones, byte order mark, tags), the
// grapheme joiner, the Hangul fillers, two Khmer vowels, the variation selectors and the code points Unicode keeps for
// more of them, and the noncharacters. Tasselli leaves out the same ones.
const INVISIBLE = /\p{Cf}|\p{Noncharacter_Code_Point}|[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2065\u3164\uFE00-\uFE0F\uFFA0\uFFF0-\uFFF8\u{E0000}-\u{E0FFF}]/gu;

// A page shows every space, and a run of them, as one plain space. Tasselli reads them the same way.
const SPACES = /[\p{Z}\t\n\v\f\r\u0085]+/gu;

const NONCHARACTERS = /\p{Noncharacter_Code_Point}/gu;

function visiblePhrase(text: string): string {
  const visible = text.replace(INVISIBLE, '').replace(SPACES, ' ');
  return (visible.trim() === '' ? text.replace(NONCHARACTERS, '\uFFFD').replace(SPACES, ' ') : visible).normalize('NFC').trim();
}

/**
 * Whether what the person typed satisfies the confirmation. Characters nobody sees are left out on both sides, as
 * Tasselli leaves them out, and every space counts as a plain one: the person types what the phrase shows. A phrase of
 * invisible characters only is kept, with each noncharacter as U+FFFD.
 */
export function phraseMatches(typed: TypedConfirmation, input: string): boolean {
  const wanted = visiblePhrase(typed.phrase);
  const given = visiblePhrase(input);
  return wanted.length > 0 && (typed.caseSensitive ? given === wanted : given.toLowerCase() === wanted.toLowerCase());
}

export type ActionOutcome =
  | { status: 'done'; value: unknown }
  | {
      status: 'failed';
      error: unknown;
      /** The failure is a step-up refusal: the handler is missing, or the person did not verify. */
      stepUp: boolean;
    };

export interface RunOptions {
  isStepUp?: (error: unknown) => boolean;
  stepUp?: StepUpHandler | undefined;
}

/**
 * Runs `action`. A step-up refusal goes to the handler; once it answers `true` the action runs again, once. Anything
 * else, a second refusal included, is reported as a failure for the caller to show: nothing is dropped silently.
 */
export async function runAction(action: () => unknown | Promise<unknown>, { isStepUp = isStepUpRequired, stepUp }: RunOptions = {}): Promise<ActionOutcome> {
  try {
    return { status: 'done', value: await action() };
  } catch (error) {
    if (!isStepUp(error)) return { status: 'failed', error, stepUp: false };
    if (!stepUp) return { status: 'failed', error, stepUp: true };
    let verified: boolean | void;
    try {
      verified = await stepUp({ error });
    } catch (handlerError) {
      return { status: 'failed', error: handlerError, stepUp: false };
    }
    if (verified !== true) return { status: 'failed', error, stepUp: true };
    try {
      return { status: 'done', value: await action() };
    } catch (second) {
      return { status: 'failed', error: second, stepUp: isStepUp(second) };
    }
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The challenge a confirmable write was refused with (403 `Bff.ActionConfirmationRequired`), read structurally. */
export function challengeOf(error: unknown): ActionChallenge | undefined {
  if (!isObject(error) || error.code !== 'Bff.ActionConfirmationRequired' || !isObject(error.challenge)) return undefined;
  return error.challenge as unknown as ActionChallenge;
}

/** Whether the BFF says the write was already committed (409 `Bff.ActionAlreadyCompleted`): a success, with no value. */
export function isAlreadyCompleted(error: unknown): boolean {
  return isObject(error) && error.code === 'Bff.ActionAlreadyCompleted';
}

/** Whether the host's state says it can challenge a confirmable write (Tasselli 0.34 `features`). */
export function confirmsActions(state: CeremonyAuthState | undefined): boolean {
  return state?.status === 'authenticated' && state.identity.features?.actionConfirmation === true;
}

/** What a confirmable send came to. */
export type ConfirmableOutcome =
  | { status: 'done'; value: unknown }
  /** The host had already committed this write: a success the page refreshes its data for. */
  | { status: 'completed' }
  | { status: 'challenge'; challenge: ActionChallenge }
  | { status: 'failed'; error: unknown };

/** Runs one send of a confirmable write and sorts its answer: done, already completed, a challenge or a failure. */
export async function sendConfirmable(send: () => unknown | Promise<unknown>): Promise<ConfirmableOutcome> {
  try {
    return { status: 'done', value: await send() };
  } catch (error) {
    if (isAlreadyCompleted(error)) return { status: 'completed' };
    const challenge = challengeOf(error);
    return challenge ? { status: 'challenge', challenge } : { status: 'failed', error };
  }
}

/** The step-up request of a challenge: limited to the methods that meet its assurance, with the write an approval is begun for and what a provider return resumes. */
export function stepUpFor(challenge: ActionChallenge, resume: { operation: string; key?: string | undefined } | undefined): { methods?: ActionChallenge['methods']; originalRequestId?: string; resume?: Readonly<Record<string, string>> } {
  return {
    ...(challenge.assurance && challenge.methods.length ? { methods: challenge.methods, ...(challenge.methods.includes('deviceKeyApproval') ? { originalRequestId: challenge.originalRequestId } : {}) } : {}),
    ...(resume ? { resume: { kind: 'action', operation: resume.operation, originalRequestId: challenge.originalRequestId, ...(resume.key === undefined ? {} : { key: resume.key }) } } : {}),
  };
}
