import type { Snippet } from 'svelte';
import { isStepUpRequired, type StepUpHandler } from './context.js';

export { isStepUpRequired, stepUpRequiredCode } from './context.js';

/** A confirmation the person completes by typing a name or phrase. It always opens the dialog. */
export interface TypedConfirmation {
  /** What must be typed, for example the name of the thing being deleted. */
  phrase: string;
  /** Label of the input. Default: the catalog message `kit.confirm.typed_label` with the phrase. */
  label?: string;
  /** Default false: `Delete` and `delete` both match unless this is true. Surrounding spaces never matter. */
  caseSensitive?: boolean;
}

/** What `<ConfirmDialog>` hands its `trigger` snippet: spread it onto the element that starts the action. */
export interface ConfirmTriggerProps {
  type: 'button';
  disabled: boolean;
  'aria-haspopup': 'dialog';
  'aria-busy': boolean | undefined;
  'aria-describedby': string | undefined;
  title: string | undefined;
  onpointerdown: (event: PointerEvent) => void;
  onclick: (event: MouseEvent) => void;
  onblur: (event: FocusEvent) => void;
  onkeydown: (event: KeyboardEvent) => void;
  onkeyup: (event: KeyboardEvent) => void;
}

export interface ConfirmDialogBase {
  title: string;
  description?: string;
  /** The action the person confirms. A rejection keeps the dialog open (or opens it) and shows the error. */
  action: () => unknown | Promise<unknown>;
  /** Text of the default trigger button. Omit it and `trigger` to open the dialog only with `show()` or `open`. */
  label?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** `danger` styles the confirm button as destructive and focuses Cancel first. Default `neutral`. */
  tone?: 'neutral' | 'danger';
  /** The action needs a step-up: Shift never skips the dialog. */
  requiresStepUp?: boolean;
  /** Replaces the provider's step-up handler for this action. */
  stepUp?: StepUpHandler;
  /** Replaces `isStepUpRequired`: which failures are step-up refusals. */
  isStepUp?: (error: unknown) => boolean;
  /** Called with the action's result once it succeeded, from the dialog or after a skip. */
  onDone?: (value: unknown) => void;
  /** Called with a failure that is not a step-up refusal. Without it the dialog opens and shows the message. */
  onError?: (error: unknown) => void;
  /** Hint under the trigger when `shiftSkip` is on. Default: catalog message `kit.confirm.shift_skip`. */
  hint?: string;
  disabled?: boolean;
  /** Programmatic open state. */
  open?: boolean;
  /** Where focus goes after the dialog closes when the trigger is gone, for example after a deletion. */
  returnFocus?: () => HTMLElement | null | undefined;
  /** Replaces the default trigger button. */
  trigger?: Snippet<[ConfirmTriggerProps]>;
  /** Extra content of the dialog body, below the description. */
  children?: Snippet;
  /** Class of the root element (the trigger wrapper). */
  class?: string;
  /** Class of the dialog. */
  dialogClass?: string;
}

/**
 * `shiftSkip` and `typed` exclude each other: a confirmation the person types cannot be skipped, so the types reject
 * the combination (and a JavaScript caller that passes both gets the dialog).
 */
export type ConfirmDialogProps = ConfirmDialogBase &
  (
    | {
        typed?: undefined;
        /** Shift+click, and Shift+Enter or Shift+Space on the trigger, run the action without the dialog. Off by default. */
        shiftSkip?: boolean;
      }
    | {
        typed: TypedConfirmation;
        shiftSkip?: never;
      }
  );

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

/** Whether what the person typed satisfies the confirmation. */
export function phraseMatches(typed: TypedConfirmation, input: string): boolean {
  const wanted = typed.phrase.trim();
  const given = input.trim();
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
