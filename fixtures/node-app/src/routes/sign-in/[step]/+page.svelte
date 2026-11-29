<script lang="ts">
  import { onMount } from 'svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  let ready = $state(false);
  let outcome = $state('');
  onMount(() => (ready = true));

  // The first write of a new browser, with the token the page was rendered with.
  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const response = await fetch('/api/login/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-app-csrf': data.csrf, 'x-app-request-id': crypto.randomUUID() },
      body: JSON.stringify({ login: 'ada@example.com', password: 'correct horse' }),
    });
    const body = await response.json();
    outcome = `${response.status} ${body.code ?? body.value?.status}`;
  }
</script>

<output data-testid="tokens">{JSON.stringify([data.outerCsrf, data.innerCsrf, data.csrf])}</output>
<form onsubmit={submit}>
  <!-- The browser names the control, so the fixture needs no catalog entry. -->
  <input type="submit" disabled={!ready} />
</form>
<output data-testid="outcome">{outcome}</output>
