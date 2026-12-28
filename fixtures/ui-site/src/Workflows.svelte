<script lang="ts">
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import WorkflowActions from '@tasselli/sveltekit-ui/WorkflowActions.svelte';
  import WorkflowEditor from '@tasselli/sveltekit-ui/WorkflowEditor.svelte';
  import { kitMessagesIt } from '@tasselli/sveltekit-ui/messages/it';
  import type { WorkflowView } from '@tasselli/sveltekit-ui/workflows';

  // The page where an administrator draws a workflow, and with `?ticket` the page of one ticket that goes through it. Both
  // run on the real client; the tests answer the routes.
  const query = new URLSearchParams(location.search);
  if (query.has('it')) document.documentElement.lang = 'it';
  const client = createClient();
  const ticket = query.has('ticket') ? client.get<WorkflowView>('/api/tickets/7/workflow') : undefined;
  const move = (key: string, from: string, reason?: string) => client.operation<WorkflowView>('/tickets/7/moves', { transition: key, from, reason }, { method: 'POST' });
  const permissions: Record<string, string> = { 'tickets.close': 'Close tickets' };
</script>

<UiProvider {client} messages={query.has('it') ? kitMessagesIt : undefined}>
  <main>
    {#if ticket}
      {#await ticket then view}
        <h1>Ticket 7</h1>
        <WorkflowActions {view} onMove={(transition, from, reason) => move(transition.key, from.key, reason)} onReload={() => client.get('/api/tickets/7/workflow')} />
      {/await}
    {:else}
      <WorkflowEditor kind="ticket" kindLabel={(kind) => (kind === 'ticket' ? 'Tickets' : undefined)} permissionLabel={(permission) => permissions[permission]} />
    {/if}
  </main>
</UiProvider>

<style>
  :global(body) {
    margin: 0;
    background: var(--kit-color-surface);
    color: var(--kit-color-text);
    font-family: var(--kit-font-family);
  }
  main {
    max-width: 96rem;
    margin: 0 auto;
    padding: 1rem;
  }
</style>
