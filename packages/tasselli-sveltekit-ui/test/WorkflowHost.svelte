<script lang="ts">
  // Mounts the workflow editor, or the buttons of an entity, inside a UiProvider, for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import WorkflowActions from '../src/WorkflowActions.svelte';
  import WorkflowEditor from '../src/WorkflowEditor.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { WorkflowActionsProps, WorkflowEditorProps } from '../src/props.js';

  let { config = {}, editor, actions }: { config?: UiConfig; editor?: WorkflowEditorProps; actions?: WorkflowActionsProps } = $props();
</script>

<UiProvider {...config}>
  {#if editor}<WorkflowEditor {...editor} />{/if}
  {#if actions}<WorkflowActions {...actions} />{/if}
</UiProvider>
