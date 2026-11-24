import type { Component } from 'svelte';
import type { DialogApi, DialogProps } from './props.js';

export type { DialogProps };
export type { DialogApi, DialogCloseReason } from './props.js';
declare const Dialog: Component<DialogProps, DialogApi>;
type Dialog = ReturnType<typeof Dialog>;
export default Dialog;
