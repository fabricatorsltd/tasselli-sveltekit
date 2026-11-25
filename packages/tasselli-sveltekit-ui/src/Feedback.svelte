<script lang="ts">
  import './theme.css';
  import ErrorCode from './ErrorCode.svelte';

  // The failure and progress lines of a ceremony. Both regions stay in the page and in the accessibility tree, so the
  // text that arrives later is announced: the failure at once (`alert`), the progress politely (`status`). Not
  // exported: the ceremony components share it.
  let { error, code, status, id, class: className }: { error?: string | undefined; code?: string | undefined; status?: string | undefined; id?: string; class?: string } = $props();
</script>

<div class={['kit-feedback', className]}>
  <p {id} class="kit-feedback__error" role="alert">{error ?? ''}</p>
  {#if error && code}<ErrorCode {code} />{/if}
  <p class="kit-feedback__status" role="status">{status ?? ''}</p>
</div>

<style>
  .kit-feedback {
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
  }
  .kit-feedback__error {
    margin: var(--kit-space-3) 0 0;
    color: var(--kit-color-error);
  }
  .kit-feedback__status {
    margin: var(--kit-space-3) 0 0;
    color: var(--kit-color-text-muted);
  }
  .kit-feedback__error:empty,
  .kit-feedback__status:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
