import type { Component } from 'svelte';
import type { FieldProps } from './props.js';

export type { FieldProps };

declare const Field: Component<FieldProps>;
type Field = ReturnType<typeof Field>;
export default Field;
