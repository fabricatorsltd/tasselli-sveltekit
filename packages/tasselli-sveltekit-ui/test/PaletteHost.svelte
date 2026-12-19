<script lang="ts">
  // Mounts the command palette inside a UiProvider for the component tests, with a button that opens it.
  import { createRawSnippet } from 'svelte';
  import UiProvider from '../src/UiProvider.svelte';
  import CommandPalette from '../src/CommandPalette.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { CommandPaletteProps } from '../src/props.js';

  let { open: initial = true, config = {}, customEmpty = false, ...rest }: CommandPaletteProps & { config?: UiConfig; customEmpty?: boolean } = $props();
  // svelte-ignore state_referenced_locally
  let open = $state(initial);
  const empty = createRawSnippet((query: () => string) => ({ render: () => `<p data-testid="custom-empty">Nothing for ${query()}</p>` }));
</script>

<button type="button" data-testid="opener" onclick={() => (open = true)}>Open</button>
<UiProvider {...config}>
  <CommandPalette bind:open {...rest} empty={customEmpty ? empty : undefined} />
</UiProvider>
<output data-testid="state">{open ? 'open' : 'closed'}</output>
