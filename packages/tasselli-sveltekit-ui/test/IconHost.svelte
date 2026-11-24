<script lang="ts">
  import UiProvider from '../src/UiProvider.svelte';
  import Dialog from '../src/Dialog.svelte';
  import Select from '../src/Select.svelte';
  import CustomIcon from './CustomIcon.svelte';
  import type { UiIconName } from '../src/context.js';

  let { only }: { only?: UiIconName } = $props();
</script>

<UiProvider icon={(name) => (only === undefined || name === only ? CustomIcon : undefined)}>
  <Dialog open title="Icons" />
  <Select label="Letter" options={[]} />
</UiProvider>
