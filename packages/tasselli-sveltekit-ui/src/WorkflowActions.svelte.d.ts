import type { Component } from 'svelte';
import type { WorkflowActionsProps } from './props.js';

export type { WorkflowActionsProps };
declare const WorkflowActions: Component<WorkflowActionsProps, object, 'view'>;
type WorkflowActions = ReturnType<typeof WorkflowActions>;
export default WorkflowActions;
