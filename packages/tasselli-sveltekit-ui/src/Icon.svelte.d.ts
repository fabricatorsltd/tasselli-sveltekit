import type { Component } from 'svelte';
import type { IconProps } from './props.js';

export type { IconProps };

declare const Icon: Component<IconProps>;
type Icon = ReturnType<typeof Icon>;
export default Icon;
