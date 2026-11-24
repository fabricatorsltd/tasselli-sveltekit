<script lang="ts">
  import { createRawSnippet } from 'svelte';
  import Dialog from '../src/Dialog.svelte';
  import type { DialogCloseReason, DialogProps } from '../src/props.js';

  let { onclose, open: initial = false, ...rest }: Partial<DialogProps> & { onclose?: (reason: DialogCloseReason) => void } = $props();
  // svelte-ignore state_referenced_locally
  let open = $state(initial);

  const body = createRawSnippet(() => ({ render: () => '<div><input aria-label="Name" /><button type="button">Inside</button></div>' }));
  const footer = createRawSnippet(() => ({ render: () => '<div><button type="button">Footer action</button></div>' }));
</script>

<button type="button" data-testid="opener" onclick={() => (open = true)}>Open</button>
<Dialog bind:open title="Rename" description="Pick a new name." {onclose} {...rest} children={body} {footer} />
<output data-testid="state">{open ? 'open' : 'closed'}</output>
