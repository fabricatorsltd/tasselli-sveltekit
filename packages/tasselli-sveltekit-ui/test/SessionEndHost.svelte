<script lang="ts">
  // The notice inside a UiProvider, with the state as a prop that a test changes.
  import UiProvider from '../src/UiProvider.svelte';
  import SessionEndNotice from '../src/SessionEndNotice.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { SessionEndNoticeProps } from '../src/props.js';

  let { config = {}, notice }: { config?: UiConfig; notice: SessionEndNoticeProps } = $props();
</script>

<UiProvider {...config}>
  <input aria-label="Before" />
  <SessionEndNotice {...notice} />
</UiProvider>
