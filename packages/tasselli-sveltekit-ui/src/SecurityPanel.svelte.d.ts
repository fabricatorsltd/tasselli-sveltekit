import type { Component } from 'svelte';
import type { SecurityActionsContext, SecurityFactor, SecurityFactorContext, SecurityPanelProps } from './props.js';

export type { SecurityActionsContext, SecurityFactor, SecurityFactorContext, SecurityPanelProps };
declare const SecurityPanel: Component<SecurityPanelProps>;
type SecurityPanel = ReturnType<typeof SecurityPanel>;
export default SecurityPanel;
