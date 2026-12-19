<script lang="ts">
  // Mounts the webhook screen inside a UiProvider (a client, the English or Italian catalog), for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import WebhookSubscriptions from '../src/WebhookSubscriptions.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { WebhookSubscriptionsProps } from '../src/props.js';

  let { config = {}, webhooks }: { config?: UiConfig; webhooks: WebhookSubscriptionsProps } = $props();
</script>

<UiProvider {...config}>
  <button type="button">Before</button>
  <WebhookSubscriptions {...webhooks} />
</UiProvider>
