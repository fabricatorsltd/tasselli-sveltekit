import type { Component } from 'svelte';
import type { ToastProps } from './props.js';

export type { ToastProps };

declare const Toast: Component<ToastProps>;
type Toast = ReturnType<typeof Toast>;
export default Toast;
