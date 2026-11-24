import type { Component } from 'svelte';
import type { SelectProps } from './props.js';

export type { SelectProps };
export type { SelectOption } from './props.js';
declare const Select: Component<SelectProps>;
type Select = ReturnType<typeof Select>;
export default Select;
