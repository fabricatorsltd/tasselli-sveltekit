import type { Component } from 'svelte';
import type { PasswordSuffixControl, StepUpDialogApi, StepUpDialogProps } from './props.js';

export type { PasswordSuffixControl, StepUpDialogApi, StepUpDialogProps };
declare const StepUpDialog: Component<StepUpDialogProps, StepUpDialogApi, 'open'>;
type StepUpDialog = ReturnType<typeof StepUpDialog>;
export default StepUpDialog;
