<script lang="ts">
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<h1 data-testid="sign-in" data-csrf={data.csrf} data-ended={data.ended}>Sign in</h1>
