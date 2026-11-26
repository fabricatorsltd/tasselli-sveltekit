<script lang="ts">
  import './theme.css';
  import { onMount, tick } from 'svelte';
  import { getUiContext } from './context.js';
  import { ceremonyErrorMessage, errorCode, traceOf } from './ceremony.js';
  import { takeLinkToken } from './link.js';
  import Button from './Button.svelte';
  import Feedback from './Feedback.svelte';
  import type { EmailConfirmationOutcome, EmailConfirmationProps } from './props.js';

  // The page an emailed confirmation link opens. Opening it confirms nothing: a mail scanner that fetches the link
  // gets this page and no more. The token comes from the fragment, leaves the address bar at once and is sent to the
  // BFF only when the person presses the button. Every refusal of the link reads the same, whatever the reason.
  let {
    client,
    operation = '/email-confirmation/complete',
    token = $bindable(''),
    tokenParameter = 'token',
    validateToken,
    headingLevel = 1,
    onConfirmed,
    header,
    footer,
    class: className,
  }: EmailConfirmationProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);

  // The codes that mean "this link will not work": the BFF's uniform refusal, and a token it could not even read.
  const refused = new Set(['Authentication.InvalidProof', 'Bff.InvalidInput']);
  // The codes after which the BFF cannot say whether the address was confirmed: sending the link again would only be
  // refused if it was, so the page stops and says so.
  const unknown = new Set(['Bff.OutcomeUnknown', 'Bff.ResponseInterrupted']);

  let mounted = $state(false);
  let pending = $state(false);
  let settled = $state<'confirmed' | 'invalid' | 'unknown' | undefined>();
  let failure = $state<{ error: unknown } | undefined>();
  let heading = $state<HTMLElement>();

  const outcome = $derived<EmailConfirmationOutcome>(settled ?? (mounted && !token ? 'missing' : 'ready'));
  const locked = $derived(pending || !mounted || !api);
  const context = $derived({ outcome, busy: pending });
  const errorText = $derived.by(() => {
    if (outcome === 'invalid') return ui.t('kit.email_confirmation.invalid');
    if (outcome === 'missing') return ui.t('kit.email_confirmation.missing');
    if (outcome === 'unknown') return ui.t('kit.email_confirmation.unknown');
    return failure ? ceremonyErrorMessage(ui, failure.error) : '';
  });
  const statusText = $derived(outcome === 'confirmed' ? ui.t('kit.email_confirmation.confirmed') : pending ? ui.t('kit.confirm.working') : '');

  onMount(() => {
    if (!token) token = takeLinkToken(tokenParameter);
    // A token of the wrong shape is refused here, as the BFF would refuse it, and never sent.
    if (token && validateToken && !validateToken(token)) {
      token = '';
      settled = 'invalid';
    }
    mounted = true;
  });

  // Once the outcome is known the button is gone: focus goes to the heading, so it is not lost on the page.
  $effect(() => {
    if (settled) void tick().then(() => heading?.focus());
  });

  async function confirm() {
    if (locked || outcome !== 'ready') return;
    pending = true;
    failure = undefined;
    try {
      const answer = await api!.operation(operation, { token });
      token = '';
      settled = 'confirmed';
      onConfirmed?.(answer.value);
    } catch (error) {
      const code = errorCode(error) ?? '';
      if (refused.has(code) || unknown.has(code)) {
        token = '';
        settled = refused.has(code) ? 'invalid' : 'unknown';
      } else failure = { error };
    } finally {
      pending = false;
    }
  }

  const Heading = $derived(`h${headingLevel}` as 'h1');
</script>

<svelte:head>
  <!-- The page holds a token until it is sent: no address it links to learns where the person came from. -->
  <meta name="referrer" content="no-referrer" />
</svelte:head>

<div class={['kit-confirm-email', className]} aria-busy={pending}>
  {#if header}{@render header(context)}{/if}
  <svelte:element this={Heading} bind:this={heading} tabindex="-1" class="kit-confirm-email__title">{ui.t('kit.email_confirmation.title')}</svelte:element>
  {#if outcome === 'ready'}
    <p class="kit-confirm-email__text">{ui.t('kit.email_confirmation.text')}</p>
    <!-- The button exists once the page has read its link: without JavaScript there is nothing it could send. -->
    {#if mounted}
      <Button tone="primary" aria-disabled={locked} aria-describedby={failure ? `${id}-error` : undefined} onclick={confirm}>{ui.t('kit.email_confirmation.submit')}</Button>
    {:else}
      <noscript><p class="kit-confirm-email__text">{ui.t('kit.email_confirmation.no_script')}</p></noscript>
    {/if}
  {/if}
  <Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={statusText} />
  {#if footer}{@render footer(context)}{/if}
</div>

<style>
  .kit-confirm-email {
    box-sizing: border-box;
    width: min(var(--kit-dialog-width), 100%);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-confirm-email__title {
    margin: 0 0 var(--kit-space-4);
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-confirm-email__title:focus {
    outline: none;
  }
  .kit-confirm-email__text {
    margin: 0 0 var(--kit-space-4);
  }
</style>
