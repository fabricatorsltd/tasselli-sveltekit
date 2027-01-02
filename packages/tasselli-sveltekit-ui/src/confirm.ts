import type { Snippet } from 'svelte';
import type { StepUpHandler } from './context.js';
import type { CeremonyClient } from './ceremony.js';
import type { ActionCall, TypedConfirmation } from '@tasselli/ui-core/confirm';

export { isStepUpRequired, stepUpRequiredCode } from './context.js';
export { actionConfirmationVerifyPath, activation, challengeNoticeKeys, challengeOf, confirmsActions, isAlreadyCompleted, isSkipKey, phraseMatches, runAction, sendConfirmable, stepUpFor } from '@tasselli/ui-core/confirm';
export type { ActionCall, ActionOutcome, ActivationInput, ActivationSource, ConfirmableOutcome, RunOptions, TypedConfirmation } from '@tasselli/ui-core/confirm';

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
  /**
   * The action the person confirms. A rejection keeps the dialog open (or opens it) and shows the error. In confirmable
   * mode it is called with an `ActionCall` when the dialog opens and again after each verification; classically it is
   * called with no argument.
   */
  action: (call?: ActionCall) => unknown | Promise<unknown>;
  /** Text of the default trigger button. Omit it and `trigger` to open the dialog only with `show()` or `open`. */
  label?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** `danger` styles the confirm button as destructive and focuses Cancel first. Default `neutral`. */
  tone?: 'neutral' | 'danger';
  /** The look of the default trigger button; `tone` is that of the dialog only. Default `neutral`. */
  triggerTone?: 'neutral' | 'primary' | 'danger';
  /** The action needs a step-up: Shift never skips the dialog. */
  requiresStepUp?: boolean;
  /** Replaces the provider's step-up handler for this action. */
  stepUp?: StepUpHandler;
  /** Replaces `isStepUpRequired`: which failures are step-up refusals. */
  isStepUp?: (error: unknown) => boolean;
  /**
   * What the action is about, as an id of the product: the item, with its revision when it has one. It is not shown. Give it
   * when `title` and `description` do not name the item. When it changes while the dialog is open or during a step-up, nothing
   * runs and the dialog asks again. With it the words may change freely; without it any change of the words counts.
   */
  item?: string | number;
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
  /**
   * Tasselli 0.34 action confirmation (Kit 0.5): opening the dialog runs `action` at once, since a write without a ticket
   * has no effect, and the dialog shows only what the host's challenge says (the resource, the phrase to type, the
   * step-up methods that meet the assurance). There is no generic "Are you sure?" step. Confirm verifies the challenge
   * (`verify`) and runs `action` again, which the BFF sends with the ticket. The write is a `confirm` entry of the
   * BFF's table, and `action` passes its call on to the operation. Without the host's capability (an older host, or one
   * that did not set up the guard) the dialog keeps the classic flow: a confirmation, then `action`; `typed` applies
   * there only, and `shiftSkip` never skips a confirmable dialog.
   */
  confirmable?: boolean;
  /**
   * The BFF operation that sends the held write again (`<operation>/resume`, served for a `confirm` entry), for a
   * verification at a provider that takes the page away: the page comes back without its state, and the dialog resumes
   * from what the BFF holds. Without it a provider verification only holds the proof, and the person confirms again.
   */
  resume?: string;
  /** Tells apart the dialogs of one `resume` operation on a page (a row id), so each takes back only its own return. */
  resumeKey?: string;
  /** The BFF operation that verifies a challenge. Default `/action-confirmations/verify`. */
  verify?: string;
  /**
   * The BFF client of the confirmable flow (the capability read, the verification, the resume). Default: the provider's
   * `client`. With `confirmable` and no client at all the dialog shows a failure, calls `onError` with a `TypeError` and
   * runs nothing, as `StepUpDialog` does without a client: it does not fall back to the classic flow, which would hide that
   * the host's challenge is never used.
   */
  client?: CeremonyClient;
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
