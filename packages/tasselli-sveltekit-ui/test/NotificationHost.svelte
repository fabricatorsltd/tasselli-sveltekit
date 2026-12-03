<script lang="ts">
  // Mounts one notification component inside a UiProvider (the Italian catalog, a client), for the component tests.
  import UiProvider from '../src/UiProvider.svelte';
  import NotificationBell from '../src/NotificationBell.svelte';
  import NotificationInbox from '../src/NotificationInbox.svelte';
  import NotificationPreferences from '../src/NotificationPreferences.svelte';
  import type { UiConfig } from '../src/context.js';
  import type { NotificationBellProps, NotificationInboxProps, NotificationPreferencesProps } from '../src/props.js';

  let {
    config = {},
    bell,
    inbox,
    preferences,
  }: { config?: UiConfig; bell?: NotificationBellProps; inbox?: NotificationInboxProps; preferences?: NotificationPreferencesProps } = $props();
</script>

<UiProvider {...config}>
  <button type="button">Before</button>
  {#if bell}<NotificationBell {...bell} />{/if}
  {#if inbox}<NotificationInbox {...inbox} />{/if}
  {#if preferences}<NotificationPreferences {...preferences} />{/if}
  <button type="button">After</button>
</UiProvider>
