<script lang="ts">
  // Rendered by the server, then hydrated: tests/table.spec.ts opens it under a policy that refuses style attributes.
  import DataTable from '@tasselli/sveltekit-ui/DataTable.svelte';

  // The names the test finds each table by.
  const names = { equal: 'Equal', template: 'Template', nested: 'Nested', wrapping: 'Wrapping' };
  const columns = [{ id: 'name', header: 'Name', rowHeader: true }, { id: 'role', header: 'Role' }];
  const four = ['a', 'b', 'c', 'd'].map((id) => ({ id, header: id }));
  const rows = [{ id: '1', name: 'Ada', role: 'Admin' }];
</script>

<div data-testid="equal">
  <DataTable label={names.equal} {columns} {rows} key={(row) => row.id}>
    {#snippet cell(row, column)}{column.id === 'name' ? row.name : row.role}{/snippet}
  </DataTable>
</div>
<div data-testid="template">
  <DataTable label={names.template} template="3fr 1fr" {columns} {rows} key={(row) => row.id}>
    {#snippet cell(row, column)}{#if column.id === 'name'}{row.name}<DataTable label={names.nested} {columns} {rows} key={(inner) => inner.id}>{#snippet cell(inner)}{inner.name}{/snippet}</DataTable>{:else}{row.role}{/if}{/snippet}
  </DataTable>
</div>
<div data-testid="wrapping">
  <DataTable label={names.wrapping} template="1fr 1fr" columns={four} {rows} key={(row) => row.id}>
    {#snippet cell(row, column)}{column.id}{/snippet}
  </DataTable>
</div>
