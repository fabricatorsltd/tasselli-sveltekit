<script lang="ts">
  import { page } from '$app/state';
  import { usePresentation } from '@fabricatorsltd/tasselli-sveltekit-presentation/time';

  let { children } = $props();
  usePresentation(() => page.data.presentation);
</script>

{@render children()}
