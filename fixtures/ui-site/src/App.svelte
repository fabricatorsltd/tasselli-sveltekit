<script lang="ts">
  import ConfirmDialog from '@tasselli/sveltekit-ui/ConfirmDialog.svelte';
  import Dialog from '@tasselli/sveltekit-ui/Dialog.svelte';
  import Toast from '@tasselli/sveltekit-ui/Toast.svelte';
  import DataTable from '@tasselli/sveltekit-ui/DataTable.svelte';
  import Field from '@tasselli/sveltekit-ui/Field.svelte';
  import Notice from '@tasselli/sveltekit-ui/Notice.svelte';
  import Select from '@tasselli/sveltekit-ui/Select.svelte';
  import UiProvider from '@tasselli/sveltekit-ui/UiProvider.svelte';
  import { createToaster } from '@tasselli/sveltekit-ui/toast';

  const toaster = createToaster();
  const counts = $state({ plain: 0, danger: 0, skip: 0, stepUp: 0, typed: 0, retried: 0, refused: 0, failing: 0 });
  let blocking = $state(false);
  let loading = $state(false);
  let verified = $state(0);
  let long = $state({ open: false, lines: 60, extra: 'none' as 'none' | 'link' | 'field' });

  let refuseOnce = true;
  const refusal = Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409 });
</script>

<UiProvider {toaster} stepUp={() => ((verified += 1), true)}>
  <main>
    <button type="button" data-testid="before">Before</button>

    <ConfirmDialog title="Delete plain?" label="Plain" action={() => (counts.plain += 1)} onDone={() => toaster.show('Plain done')} />
    <ConfirmDialog title="Delete danger?" label="Danger" tone="danger" action={() => (counts.danger += 1)} />
    <ConfirmDialog title="Delete skippable?" label="Skippable" shiftSkip action={() => (counts.skip += 1)} />
    <ConfirmDialog
      title="Delete failing?"
      label="Failing"
      shiftSkip
      action={() => {
        counts.failing += 1;
        throw new Error('failed');
      }}
    />
    <ConfirmDialog title="Delete protected?" label="Protected" shiftSkip requiresStepUp action={() => (counts.stepUp += 1)} />
    <ConfirmDialog title="Delete named?" label="Typed" typed={{ phrase: 'acme' }} action={() => (counts.typed += 1)} />
    <ConfirmDialog
      title="Delete refused?"
      label="Refused"
      shiftSkip
      action={() => {
        counts.refused += 1;
        if (refuseOnce) {
          refuseOnce = false;
          throw refusal;
        }
        counts.retried += 1;
      }}
    />

    <button type="button" data-testid="block" onclick={() => (blocking = true)}>Block</button>
    <Dialog bind:open={blocking} title="Blocking" dismissible={false}>
      <p>Needs an answer.</p>
      {#snippet footer()}
        <button type="button" onclick={() => (blocking = false)}>Answer</button>
      {/snippet}
    </Dialog>

    <button type="button" data-testid="long" onclick={() => (long.open = true)}>Long</button>
    <Dialog bind:open={long.open} title="Terms" role="alertdialog">
      <div data-testid="long-text">{#each { length: long.lines } as _, line (line)}<p>Line {line + 1} of the text.</p>{/each}</div>
      {#if long.extra === 'link'}<a href="#terms">All terms</a>{/if}
      {#if long.extra === 'field'}<input aria-label="Phrase" />{/if}
      {#snippet footer()}
        <button type="button" onclick={() => (long.open = false)}>Accept</button>
        <button type="button" onclick={() => (long.lines = long.lines === 60 ? 1 : 60)}>Toggle length</button>
        <button type="button" onclick={() => (long.extra = long.extra === 'none' ? 'link' : long.extra === 'link' ? 'field' : 'none')}>Next content</button>
      {/snippet}
    </Dialog>
    <ConfirmDialog title="Delete everything?" label="Long destructive" tone="danger" action={() => (counts.danger += 1)}>
      {#snippet children()}{#each { length: 60 } as _, line (line)}<p>Item {line + 1} goes.</p>{/each}{/snippet}
    </ConfirmDialog>

    <section aria-label="Display" data-testid="display">
      <Field label="Email" name="email" type="email" hint="We send the receipt here." error="Enter a valid address." required />
      <Select label="Role" options={[{ value: 'a', label: 'Admin' }, { value: 'm', label: 'Member' }]} placeholder />
      <Notice kind="info" text="Information notice." />
      <Notice kind="success" text="Saved." />
      <Notice kind="warning" text="Check the billing page." />
      <Notice kind="error" text="Could not save." code="0af7651916cd43dd8448eb211c80319c" />
      <DataTable label="People" columns={[{ id: 'name', header: 'Name', rowHeader: true }, { id: 'role', header: 'Role' }]} rows={[{ id: '1', name: 'Ada', role: 'Admin' }, { id: '2', name: 'Grace', role: 'Member' }]} key={(row) => row.id}>
        {#snippet cell(row, column)}{column.id === 'name' ? row.name : row.role}{/snippet}
      </DataTable>
      <div style="width: 18rem">
        <DataTable label="Narrow people" columns={[{ id: 'name', header: 'Name', rowHeader: true }, { id: 'role', header: 'Role' }]} rows={[{ id: '1', name: 'Ada', role: 'Admin' }]} key={(row) => row.id}>
          {#snippet cell(row, column)}{column.id === 'name' ? row.name : row.role}{/snippet}
        </DataTable>
      </div>
      <button type="button" data-testid="toggle-loading" onclick={() => (loading = !loading)}>Toggle loading</button>
      <DataTable label="Empty people" {loading} columns={[{ id: 'name', header: 'Name' }]} rows={[] as { id: string; name: string }[]} key={(row) => row.id}>
        {#snippet cell(row)}{row.name}{/snippet}
      </DataTable>
    </section>

    <output data-testid="counts">{JSON.stringify({ ...counts, verified })}</output>
    <button type="button" data-testid="after">After</button>
  </main>
  <Toast />
</UiProvider>
