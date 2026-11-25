import type { Component } from 'svelte';
import type { AccessibilityPanelProps } from './accessibility-props.js';

export type { AccessibilityPanelProps };
declare const AccessibilityPanel: Component<AccessibilityPanelProps>;
type AccessibilityPanel = ReturnType<typeof AccessibilityPanel>;
export default AccessibilityPanel;
