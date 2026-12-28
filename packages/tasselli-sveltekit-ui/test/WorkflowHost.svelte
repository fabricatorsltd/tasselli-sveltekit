<script lang="ts">
  // Mounts the workflow editor, or the buttons of an entity, inside a UiProvider, for the component tests.
  import { untrack } from 'svelte';
  import UiProvider from '../src/UiProvider.svelte';
  import WorkflowActions from '../src/WorkflowActions.svelte';
  import WorkflowEditor from '../src/WorkflowEditor.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { WorkflowActionsProps, WorkflowEditorProps } from '../src/props.js';

  let { config = {}, editor, actions, live }: { config?: UiConfig; editor?: WorkflowEditorProps; actions?: WorkflowActionsProps; live?: object } = $props();

  // A view the page keeps in deep state and changes in place.
  const held = $state(untrack(() => live));
  export const change = (next: object) => void Object.assign(held!, next);
</script>

<UiProvider {...config}>
  {#if editor}<WorkflowEditor {...editor} />{/if}
  {#if actions}<WorkflowActions {...actions} view={held ?? actions.view} />{/if}
</UiProvider>
