import type { Component } from 'svelte';
import type { UiProviderProps } from './props.js';

export type { UiProviderProps };

declare const UiProvider: Component<UiProviderProps>;
type UiProvider = ReturnType<typeof UiProvider>;
export default UiProvider;
