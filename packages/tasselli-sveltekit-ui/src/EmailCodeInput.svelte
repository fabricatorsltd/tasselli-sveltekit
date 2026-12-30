<script lang="ts">
  import './theme.css';
  import { onMount } from 'svelte';
  import { emailCodeCharacters, groupEmailCode } from '@tasselli/ui-core/email-code';
  import type { EmailCodeInputProps } from './props.js';

  // One input for an emailed confirmation code, not six boxes: the browser and password managers can fill it from the
  // mail (`one-time-code`), a phone shows the keyboard of the format, and a pasted code loses its spaces and hyphens.
  // The value is shown as two groups of three. Without JavaScript it is a plain text input whose value the server reads.
  let {
    label,
    format = 'numeric',
    value = $bindable(''),
    name = 'code',
    hint,
    error,
    disabled,
    required = true,
    class: className,
    'aria-describedby': own,
    oncode,
    autofocus,
    ...rest
  }: EmailCodeInputProps = $props();

  const id = $props.id();
  const describedby = $derived([own ?? undefined, hint ? `${id}-hint` : undefined, `${id}-error`].filter(Boolean).join(' '));

  // Without JavaScript the server reads the raw value, separators and all, up to Tasselli's 32 characters; once the
  // formatter runs, six characters and the space between the groups.
  let mounted = $state(false);
  onMount(() => {
    mounted = true;
  });
  const maxlength = $derived(mounted ? 7 : 32);

  function show(input: HTMLInputElement, typed: string, caret: number) {
    const code = emailCodeCharacters(typed, format);
    // The caret stays after the same code character it followed.
    const before = emailCodeCharacters(typed.slice(0, caret), format).length;
    const shown = groupEmailCode(code);
    value = shown;
    input.value = shown;
    const position = before > 3 ? before + 1 : before;
    if (document.activeElement === input) input.setSelectionRange(position, position);
    oncode?.(code);
  }

  function oninput(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    show(input, input.value, input.selectionStart ?? input.value.length);
  }

  function onpaste(event: ClipboardEvent) {
    const pasted = event.clipboardData?.getData('text');
    if (pasted === undefined) return;
    event.preventDefault();
    const input = event.currentTarget as HTMLInputElement;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const clean = pasted.replace(/[\s._-]/g, '').toUpperCase();
    show(input, input.value.slice(0, start) + clean + input.value.slice(end), start + clean.length);
  }
</script>

<div class={['kit-field', 'kit-email-code', className]}>
  <label class="kit-field__label" for="{id}-input">{label}</label>
  <!-- svelte-ignore a11y_autofocus -->
  <input
    {...rest}
    id="{id}-input"
    class="kit-field__input kit-email-code__input"
    type="text"
    {name}
    {value}
    {disabled}
    {required}
    {maxlength}
    {autofocus}
    autocomplete="one-time-code"
    inputmode={format === 'numeric' ? 'numeric' : 'text'}
    autocapitalize={format === 'numeric' ? 'off' : 'characters'}
    autocorrect="off"
    spellcheck="false"
    aria-invalid={error ? true : undefined}
    aria-describedby={describedby}
    {oninput}
    {onpaste}
  />
  {#if hint}<p id="{id}-hint" class="kit-field__hint">{hint}</p>{/if}
  <p id="{id}-error" class="kit-field__error" aria-live="polite">{error ?? ''}</p>
</div>

<style>
  .kit-field {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-field__label {
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-field__input {
    box-sizing: border-box;
    min-height: var(--kit-control-height);
    padding: 0 var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface);
    color: inherit;
    font: inherit;
  }
  .kit-email-code__input {
    width: 100%;
    max-width: 12em;
    font-variant-numeric: tabular-nums;
    letter-spacing: 0.15em;
  }
  .kit-field__input:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-field__input:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }
  .kit-field__input[aria-invalid='true'] {
    border-color: var(--kit-color-error);
  }
  .kit-field__hint {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-field__error {
    margin: 0;
    color: var(--kit-color-error);
    font-size: var(--kit-font-size-small);
  }
  .kit-field__error:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (forced-colors: active) {
    .kit-field__input {
      border-color: FieldText;
    }
    .kit-field__input[aria-invalid='true'] {
      border-width: 3px;
    }
  }
</style>
