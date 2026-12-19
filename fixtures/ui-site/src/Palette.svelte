<script lang="ts">
  import CommandPalette from '@tasselli/sveltekit-ui/CommandPalette.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import { createShortcuts } from '@tasselli/sveltekit-ui/shortcuts';
  import { onMount } from 'svelte';

  let open = $state(false);
  let chosen = $state('');
  const commands = [
    { id: 'orders', title: 'Orders', link: '/orders' },
    { id: 'invoices', title: 'Invoices', link: '/invoices' },
  ];
  const shortcuts = createShortcuts({ bindings: [{ id: 'palette.open', keys: 'Mod+K', run: () => (open = true) }] });
  onMount(() => shortcuts.attach());
</script>

<UiProvider>
  <main>
    <input data-testid="page-field" aria-label="Page field" />
    <button type="button" data-testid="opener" onclick={() => (open = true)}>Open palette</button>
    <output data-testid="chosen">{chosen}</output>
  </main>
  <CommandPalette bind:open {commands} onselect={(item) => (chosen = item.id)} />
</UiProvider>
