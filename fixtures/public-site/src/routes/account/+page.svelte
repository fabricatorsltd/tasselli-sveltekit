<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>Account | Acme Docs</title>
  <meta name="description" content="Your Acme account." />
</svelte:head>

<main>
  <h1>Account</h1>
  {#if data.user}
    <p data-testid="user">Signed in as {data.user}</p>
  {:else}
    <p>You are not signed in.</p>
  {/if}
</main>
