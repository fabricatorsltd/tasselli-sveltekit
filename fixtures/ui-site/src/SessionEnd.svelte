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
  // Forms for the end of the session: what a script handles is counted, the rest leaves the page.
  const forms = query.has('forms');
  let handled = $state(0);
</script>

<UiProvider {client} messages={query.has('it') ? kitMessagesIt : undefined}>
  <main>
    {#if mounted}<SessionEndNotice signInHref="/sign-in" onEnd={({ reason }) => ends.push(reason)} holdForms={!query.has('free')} />{/if}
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
    {#if forms}
      <form method="post" action="/orders"><input aria-label="Order" name="action" /><button name="kind" value="draft">Save order</button></form>
      <form method="post" action="/orders" onsubmit={(event) => { event.preventDefault(); handled += 1; }}><button>Save by script</button></form>
      <form method="post" action="/sign-in?/password"><button>Sign in natively</button></form>
      <form method="post" action="/sign-out" data-kit-after-end><button>Sign out</button></form>
      <form method="get" action="/orders"><button formmethod="post">Post from a search</button><button>Search</button></form>
      <output data-testid="handled">{handled}</output>
    {/if}
    <output data-testid="ends">{ends.join(' ')}</output>
    <p data-testid="last">Last</p>
  </main>
</UiProvider>
