<script lang="ts">
  import ConfirmDialog from '@fabricatorsltd/tasselli-sveltekit-ui/ConfirmDialog.svelte';
  import Dialog from '@fabricatorsltd/tasselli-sveltekit-ui/Dialog.svelte';
  import Toast from '@fabricatorsltd/tasselli-sveltekit-ui/Toast.svelte';
  import UiProvider from '@fabricatorsltd/tasselli-sveltekit-ui/UiProvider.svelte';
  import { createToaster } from '@fabricatorsltd/tasselli-sveltekit-ui/toast';

  const toaster = createToaster();
  const counts = $state({ plain: 0, skip: 0, stepUp: 0, typed: 0, retried: 0, refused: 0 });
  let blocking = $state(false);
  let verified = $state(0);

  let refuseOnce = true;
  const refusal = Object.assign(new Error('refused'), { code: 'Bff.StepUpRequired', status: 409 });
</script>

<UiProvider {toaster} stepUp={() => ((verified += 1), true)}>
  <main>
    <button type="button" data-testid="before">Before</button>

    <ConfirmDialog title="Delete plain?" label="Plain" action={() => (counts.plain += 1)} onDone={() => toaster.show('Plain done')} />
    <ConfirmDialog title="Delete skippable?" label="Skippable" shiftSkip action={() => (counts.skip += 1)} />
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

    <output data-testid="counts">{JSON.stringify({ ...counts, verified })}</output>
    <button type="button" data-testid="after">After</button>
  </main>
  <Toast />
</UiProvider>
