<script lang="ts">
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import Dialog from '@tasselli/sveltekit-ui/Dialog.svelte';
  import SessionEndNotice from '@tasselli/sveltekit-ui/SessionEndNotice.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import { kitMessagesIt } from '@tasselli/sveltekit-ui/messages/it';

  // The notice on a page with a form, on the real client; the tests answer `/api/state`.
  const query = new URLSearchParams(location.search);
  const client = createClient();
  let ends = $state<string[]>([]);
  let open = $state(false);
  let inner = $state(false);
  let long = $state(false);
  let brief = $state(false);
  let there = $state(true);
  let mounted = $state(true);
</script>

<UiProvider {client} messages={query.has('it') ? kitMessagesIt : undefined}>
  <main>
    {#if mounted}<SessionEndNotice signInHref="/sign-in" onEnd={({ reason }) => ends.push(reason)} />{/if}
    <label>Message <textarea></textarea></label>
    <button type="button" onclick={() => (open = true)}>Open dialog</button>
    <button type="button" onclick={() => (mounted = false)}>Remove notice</button>
    <Dialog bind:open title="Rename">
      <input aria-label="Name" />
      <button type="button" onclick={() => (inner = true)}>Open details</button>
      <Dialog bind:open={inner} title="Details"><input aria-label="Detail" /></Dialog>
      {#snippet footer()}<button type="button" onclick={() => (open = false)}>Done</button>{/snippet}
    </Dialog>
    <button type="button" onclick={() => (long = true)}>Open long form</button>
    <Dialog bind:open={long} title="Long form">
      {#each { length: 30 }, index}<p><label>Field {index + 1} <input /></label></p>{/each}
      {#snippet footer()}<button type="button" onclick={() => (long = false)}>Save</button>{/snippet}
    </Dialog>
    <button type="button" onclick={() => (brief = true)}>Open question</button>
    <button type="button" onclick={() => (there = false)}>Take question away</button>
    {#if there}<Dialog bind:open={brief} title="Question" closeButton={false}><p>Text only.</p></Dialog>{/if}
    <output data-testid="ends">{ends.join(' ')}</output>
    <p data-testid="last">Last</p>
  </main>
</UiProvider>
