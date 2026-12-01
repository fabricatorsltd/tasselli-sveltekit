<script lang="ts">
  import { setUiContext } from './context.js';
  import type { UiProviderProps } from './props.js';

  let { children, messages, icon, errorMessage, stepUp, toaster, client, apiBase, qr, formatInstant }: UiProviderProps = $props();

  // Read on use, so a provider whose props change keeps working.
  setUiContext(() => ({ messages, icon, errorMessage, stepUp, toaster, client, apiBase, qr, formatInstant }));
</script>

{@render children()}
