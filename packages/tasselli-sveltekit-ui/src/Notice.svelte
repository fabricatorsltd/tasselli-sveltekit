<script lang="ts">
  import './theme.css';
  import { getUiContext } from './context.js';
  import ErrorCode from './ErrorCode.svelte';
  import Icon from './Icon.svelte';
  import type { NoticeProps } from './props.js';

  // An inline message. An error is an `alert` (announced at once), the other kinds a `status` (announced politely).
  // The kind is also written for assistive technology and drawn as a glyph, so it never depends on color alone.
  let { kind = 'info', text, error, code, children, actions, class: className }: NoticeProps = $props();

  const ui = getUiContext();
  const message = $derived(text ?? (error !== undefined ? ui.errorMessage(error) : undefined));
  const trace = $derived(code ?? (typeof error === 'object' && error !== null && typeof (error as { traceId?: unknown }).traceId === 'string' ? (error as { traceId: string }).traceId : undefined));
</script>

<div class={['kit-notice', `kit-notice--${kind}`, className]} role={kind === 'error' ? 'alert' : 'status'} data-notice>
  <Icon name={kind} class="kit-notice__icon" />
  <div class="kit-notice__content">
    <span class="kit-notice__kind">{ui.t(`kit.notice.${kind}`)}:{' '}</span>
    {#if children}{@render children()}{:else}<span class="kit-notice__text">{message}</span>{/if}
    {#if trace}<ErrorCode code={trace} />{/if}
  </div>
  {#if actions}<div class="kit-notice__actions">{@render actions()}</div>{/if}
</div>

<style>
  .kit-notice {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-3);
    padding: var(--kit-space-3) var(--kit-space-4);
    border: var(--kit-border-width) solid currentColor;
    border-inline-start-width: 0.25rem;
    border-radius: var(--kit-radius);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
  }
  .kit-notice--info {
    background: var(--kit-color-info-surface);
    color: var(--kit-color-info);
  }
  .kit-notice--success {
    background: var(--kit-color-success-surface);
    color: var(--kit-color-success);
  }
  .kit-notice--warning {
    background: var(--kit-color-warning-surface);
    color: var(--kit-color-warning);
  }
  .kit-notice--error {
    background: var(--kit-color-error-surface);
    color: var(--kit-color-error);
  }
  :global(.kit-notice__icon) {
    flex: none;
    margin-block-start: 0.2em;
    font-size: 1.25em;
  }
  .kit-notice__content {
    flex: 1;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .kit-notice__kind {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .kit-notice__actions {
    flex: none;
  }
  @media (forced-colors: active) {
    .kit-notice {
      border-color: CanvasText;
      color: CanvasText;
    }
  }
</style>
