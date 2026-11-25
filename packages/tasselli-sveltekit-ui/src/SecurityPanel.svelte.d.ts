import type { Component } from 'svelte';
import type { SecurityFactor, SecurityPanelProps } from './props.js';

export type { SecurityFactor, SecurityPanelProps };
declare const SecurityPanel: Component<SecurityPanelProps>;
type SecurityPanel = ReturnType<typeof SecurityPanel>;
export default SecurityPanel;
