import { getContext, setContext } from 'svelte';
import type { Drawing, Path } from '@tasselli/ui-core/workflow-definition';
import type { WorkflowKind, WorkflowLimits, WorkflowText } from './workflows.js';

// What the parts of the workflow editor share: the drawing on the screen, the one way to change it, and the words around
// it. The editor provides it; the parts keep nothing of the definition themselves.

export interface WorkflowForm {
  readonly drawing: Drawing;
  readonly kind: WorkflowKind;
  readonly limits: WorkflowLimits;
  /** The language of the names on the screen. */
  readonly locale: string | undefined;
  apply(change: (drawing: Drawing) => Drawing): void;
  /** What the server said about a place, in words; undefined when it said nothing. */
  errorAt(path: Path): string | undefined;
  /** A change that a screen reader could miss, for the status line. */
  say(text: string): void;
  /** Holds the drawing back from being saved, or lets it go: what a field shows was refused and is not in the drawing. */
  hold(refused: boolean): void;
  /** Moves focus to the control of a place once the page has it. */
  focus(path: Path): Promise<void>;
  label(text: WorkflowText, key: string): string;
  languageName(language: string): string;
  stateName(key: string): string;
  permissionLabel(permission: string): string;
  webhookLabel(type: string): string;
  describe(what: 'mark' | 'trigger' | 'action', key: string, description: string): string;
}

const key = Symbol('workflow-form');

export const setWorkflowForm = (form: WorkflowForm) => setContext(key, form);
export const getWorkflowForm = () => getContext<WorkflowForm>(key);
