import type { Component } from 'svelte';
import type { ConfirmDialogProps } from './confirm.js';

export type { ActionCall, ActionOutcome, ConfirmDialogBase, ConfirmDialogProps, ConfirmTriggerProps, TypedConfirmation } from './confirm.js';

/** `show()` opens the dialog programmatically (the same as setting `open`). */
declare const ConfirmDialog: Component<ConfirmDialogProps, { show(): void }>;
type ConfirmDialog = ReturnType<typeof ConfirmDialog>;
export default ConfirmDialog;
