<script lang="ts">
  import UiProvider from '../src/UiProvider.svelte';
  import Probe from './Probe.svelte';

  const outer = { 'kit.dialog.close': 'outer-close', 'kit.confirm.cancel': 'outer-cancel' };
  const inner = { 'kit.dialog.close': 'inner-close' };
  const byCode = (code: string, text: string) => (error: unknown) => ((error as { code?: string }).code === code ? text : undefined);
</script>

<UiProvider messages={outer} errorMessage={byCode('A', 'outer says A')}>
  <UiProvider messages={inner} errorMessage={byCode('B', 'inner says B')}>
    <Probe />
  </UiProvider>
</UiProvider>
