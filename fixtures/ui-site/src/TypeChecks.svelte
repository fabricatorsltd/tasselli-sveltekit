<script lang="ts">
  // Not rendered: svelte-check (npm run check) proves what a product's editor sees from the package's .svelte.d.ts
  // files: Row is inferred from `rows`, and the two ConfirmDialog forms are accepted. The rejected combination is in
  // types.ts, where `@ts-expect-error` can be written.
  import ConfirmDialog from '@fabricatorsltd/tasselli-sveltekit-ui/ConfirmDialog.svelte';
  import DataTable from '@fabricatorsltd/tasselli-sveltekit-ui/DataTable.svelte';

  type Person = { id: string; name: string };
  const rows: Person[] = [{ id: '1', name: 'Ada' }];
  const action = async () => {};
</script>

<!-- Row is inferred from rows: key and the cell snippet see a Person. -->
<DataTable label="People" columns={[{ id: 'n', header: 'Name' }]} {rows} key={(row) => row.id}>
  {#snippet cell(row)}{row.name}{/snippet}
</DataTable>

<ConfirmDialog title="Delete?" {action} shiftSkip />
<ConfirmDialog title="Delete?" {action} typed={{ phrase: 'acme' }} />
