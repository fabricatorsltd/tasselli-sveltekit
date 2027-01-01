import type { Component } from 'svelte';
import type { ButtonProps } from './props.js';

export type { ButtonProps };

declare const Button: Component<ButtonProps, {}, 'element'>;
type Button = ReturnType<typeof Button>;
export default Button;
