<script lang="ts">
  import ConfirmDialog from '@tasselli/sveltekit-ui/ConfirmDialog.svelte';
  import DataTable from '@tasselli/sveltekit-ui/DataTable.svelte';
  import Field from '@tasselli/sveltekit-ui/Field.svelte';
  import Notice from '@tasselli/sveltekit-ui/Notice.svelte';
  import Select from '@tasselli/sveltekit-ui/Select.svelte';
  import Toast from '@tasselli/sveltekit-ui/Toast.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import { createToaster } from '@tasselli/sveltekit-ui/toast';

  // The UI primitives rendered by SvelteKit in workerd, with Node.js compatibility off (see smoke.mjs).
  const toaster = createToaster();
  const rows = [{ id: '1', name: 'Ada' }];
</script>

<UiProvider {toaster}>
  <ConfirmDialog title="Delete?" label="Delete" shiftSkip action={() => {}} />
  <Field label="Email" name="email" />
  <Select label="Role" options={[{ value: 'a', label: 'Admin' }]} />
  <Notice kind="error" text="Failed" />
  <DataTable label="People" columns={[{ id: 'name', header: 'Name' }]} {rows} key={(row) => row.id}>
    {#snippet cell(row)}{row.name}{/snippet}
  </DataTable>
  <Toast />
</UiProvider>
