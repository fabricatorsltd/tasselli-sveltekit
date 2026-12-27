import type { Component } from 'svelte';
import type { WorkflowEditorProps } from './props.js';

export type { WorkflowEditorProps };
declare const WorkflowEditor: Component<WorkflowEditorProps>;
type WorkflowEditor = ReturnType<typeof WorkflowEditor>;
export default WorkflowEditor;
