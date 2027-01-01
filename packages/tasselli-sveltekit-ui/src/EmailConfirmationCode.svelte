<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { longWaitText, newerMessage, waitOf } from '@tasselli/ui-core/context';
  import { getUiContext } from './context.js';
  import { ceremonyErrorMessage, errorCode, traceOf } from './ceremony.js';
  import { normalizeEmailCode, type EmailCodeFormat } from '@tasselli/ui-core/email-code';
  import type { KitMessageKey } from './messages.js';
  import Button from './Button.svelte';
  import EmailCodeInput from './EmailCodeInput.svelte';
  import Feedback from './Feedback.svelte';
  import type { EmailCodeConfirmation, EmailConfirmationCodeOutcome, EmailConfirmationCodeProps } from './props.js';

  // Confirms the signed-in person's email address with a code mailed by Tasselli 0.30: ask for a code, type it, ask for
  // a new one after a cooldown. The challenge id stays in the BFF. Both steps are real forms: with JavaScript they go
  // through the client, without it they post to the page's form actions (`emailConfirmationForm` of the BFF package).
  // The backend answers a request alike whether a mail went out or not, so nothing here says that one was sent.
  let {
    client,
    operations = {},
    page,
    form = null,
    actions = {},
    title,
    headingLevel = 2,
    onConfirmed,
    header,
    footer,
    class: className,
  }: EmailConfirmationCodeProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);
  const paths = $derived({
    request: operations.request ?? '/email-confirmation/request',
    resend: operations.resend ?? '/email-confirmation/resend',
    code: operations.code ?? '/email-confirmation/code',
  });

  // The codes after which the held challenge can no longer confirm: a new code is needed.
  const spentCodes = new Set(['Authentication.EmailConfirmationExpired', 'Authentication.InvalidProof', 'Bff.ChallengeExpired']);
  const unknownCodes = new Set(['Bff.OutcomeUnknown', 'Bff.ResponseInterrupted']);

  const isConfirmation = (value: unknown): value is EmailCodeConfirmation => {
    const item = value as EmailCodeConfirmation | null;
    return !!item && (item.mode === 'code' || item.mode === 'link') && typeof item.resendAt === 'string' && (item.mode === 'link' || item.codeFormat === 'numeric' || item.codeFormat === 'alphanumeric');
  };

  let outcome = $state<EmailConfirmationCodeOutcome>('start');
  let confirmation = $state<EmailCodeConfirmation | null>(null);
  let resendAt = $state(0);
  let value = $state('');
  let codeError = $state('');
  let failure = $state<{ key?: KitMessageKey; error?: unknown; wait?: number } | undefined>();
  let pending = $state(false);
  let mounted = $state(false);
  let now = $state(Date.now());
  let root = $state<HTMLElement>();
  let heading = $state<HTMLElement>();

  const format = $derived<EmailCodeFormat>(confirmation?.codeFormat ?? 'numeric');
  const remaining = $derived(mounted ? Math.max(0, Math.ceil((resendAt - now) / 1000)) : 0);
  const locked = $derived(pending || !api);
  const context = $derived({ outcome, busy: pending });

  function adopt(next: EmailCodeConfirmation) {
    confirmation = next;
    resendAt = Date.parse(next.resendAt) || 0;
    outcome = next.mode;
  }

  // Reads a failure of either path: a client error, or the `error` of a form action (the same code and status).
  function settle(error: unknown) {
    const code = errorCode(error) ?? '';
    codeError = '';
    failure = undefined;
    if (code === 'Authentication.EmailConfirmationWrongCode') codeError = ui.t('kit.email_code.wrong');
    else if (code === 'Bff.InvalidInput') codeError = ui.t(format === 'numeric' ? 'kit.email_code.invalid_numeric' : 'kit.email_code.invalid_alphanumeric');
    else if (code === 'Authentication.EmailConfirmationExhausted') {
      outcome = 'spent';
      failure = { key: 'kit.email_code.exhausted' };
    } else if (spentCodes.has(code)) {
      outcome = 'spent';
      failure = { key: 'kit.email_code.spent' };
    } else if (code === 'Authentication.EmailConfirmationUsed') {
      // Spent by an earlier confirmation of this person: the address is confirmed.
      outcome = 'confirmed';
      onConfirmed?.(undefined);
    } else if (unknownCodes.has(code)) {
      outcome = 'unknown';
      failure = { key: 'kit.email_code.unknown' };
    } else if (code === 'Bff.ResendTooSoon' || (error as { status?: unknown })?.status === 429) {
      now = Date.now();
      const wait = waitOf(error, now) ?? 30_000;
      resendAt = now + wait;
      failure = { key: 'kit.email_code.too_soon', wait };
    } else failure = { error };
  }

  // The server's answer after a post without JavaScript, or the confirmation in progress it holds.
  untrack(() => {
    if (page?.confirmation && isConfirmation(page.confirmation)) adopt(page.confirmation);
    if (form?.step === 'request' && !form.error && isConfirmation(form.value)) adopt(form.value);
    if (form?.step === 'code' && !form.error) outcome = 'confirmed';
    if (form?.error) settle(form.error);
  });
  // After a post without JavaScript the page loads anew, and a live region present at load is not announced: the
  // failure takes focus instead, the input for a code error (its error is in its description), else the heading.
  const serverFocus = untrack(() => (form?.error ? (codeError && outcome === 'code' ? 'input' : 'heading') : undefined));

  onMount(() => {
    mounted = true;
  });

  // Ticks the resend cooldown only while it runs.
  $effect(() => {
    if (!mounted || resendAt <= Date.now()) return;
    const timer = setInterval(() => {
      now = Date.now();
      if (now >= resendAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  });

  const codeInput = () => root?.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]') ?? undefined;

  async function request(event: SubmitEvent) {
    // Without a client the form posts to the page's action.
    if (!api) return;
    event.preventDefault();
    if (locked || remaining > 0) return;
    pending = true;
    failure = undefined;
    codeError = '';
    try {
      const answer = await api.operation(outcome === 'start' ? paths.request : paths.resend, {});
      if (!isConfirmation(answer.value)) throw Object.assign(new Error('Bff.InvalidBackendResponse'), { code: 'Bff.InvalidBackendResponse' });
      value = '';
      adopt(answer.value);
      now = Date.now();
      if (outcome === 'code') void tick().then(() => codeInput()?.focus());
    } catch (error) {
      settle(error);
    } finally {
      pending = false;
    }
  }

  async function confirm(event: SubmitEvent) {
    if (!api) return;
    event.preventDefault();
    if (locked) return;
    const code = normalizeEmailCode(value, format);
    if (code === undefined) {
      codeError = ui.t(format === 'numeric' ? 'kit.email_code.invalid_numeric' : 'kit.email_code.invalid_alphanumeric');
      codeInput()?.focus();
      return;
    }
    pending = true;
    failure = undefined;
    codeError = '';
    try {
      const answer = await api.operation(paths.code, { code });
      value = '';
      outcome = 'confirmed';
      onConfirmed?.(answer.value);
    } catch (error) {
      settle(error);
      if (codeError) codeInput()?.focus();
    } finally {
      pending = false;
    }
  }

  // Once the code step is over, focus goes to the heading, so it is not lost with the form.
  $effect(() => {
    if (outcome === 'confirmed' || outcome === 'unknown' || outcome === 'spent') void tick().then(() => untrack(() => mounted) && heading?.focus());
  });

  // A long wait is named once, when it begins: the line is a live region, and does not count down. It goes when the wait
  // is over, which a page without JavaScript cannot tell.
  const waited = $derived(failure?.wait !== undefined && mounted && remaining === 0);
  const waitText = $derived(longWaitText(ui.t, failure?.wait));
  const remainingText = $derived(longWaitText(ui.t, remaining * 1000));
  const errorText = $derived(waited ? '' : waitText !== undefined ? newerMessage(ui.t, 'kit.email_code.too_soon_wait', { time: waitText }) : failure ? (failure.key ? ui.t(failure.key) : ceremonyErrorMessage(ui, failure.error)) : '');
  const statusText = $derived(outcome === 'confirmed' ? ui.t('kit.email_code.confirmed') : pending ? ui.t('kit.confirm.working') : '');
  const resendLabel = $derived(
    outcome === 'start'
      ? ui.t('kit.email_code.request')
      : remaining > 0
        ? remainingText !== undefined
          ? newerMessage(ui.t, 'kit.email_code.resend_wait_long', { time: remainingText, seconds: remaining })
          : ui.t('kit.email_code.resend_wait', { seconds: remaining })
        : outcome === 'link'
          ? ui.t('kit.email_code.resend_link')
          : ui.t('kit.email_code.resend'),
  );
  const Heading = $derived(`h${headingLevel}` as 'h2');
</script>

<div bind:this={root} class={['kit-email-confirm', className]} aria-busy={pending}>
  {#if header}{@render header(context)}{/if}
  <!-- svelte-ignore a11y_autofocus -->
  <svelte:element this={Heading} bind:this={heading} tabindex="-1" class="kit-email-confirm__title" autofocus={serverFocus === 'heading' || undefined}>{title ?? ui.t('kit.email_code.title')}</svelte:element>
  {#if outcome !== 'confirmed' && outcome !== 'unknown'}
    {#if outcome === 'start'}<p class="kit-email-confirm__text">{ui.t('kit.email_code.intro')}</p>{/if}
    {#if outcome === 'link'}<p class="kit-email-confirm__text">{ui.t('kit.email_code.link')}</p>{/if}
    {#if outcome === 'code'}
      <form class="kit-email-confirm__form" method="POST" action={actions.code ?? '?/code'} novalidate onsubmit={confirm}>
        {#if page}
          <input type="hidden" name="csrf" value={page.csrf} />
          <input type="hidden" name="requestId" value={page.requestIds.code} />
        {/if}
        <EmailCodeInput
          label={ui.t('kit.email_code.label')}
          {format}
          bind:value
          hint={ui.t(format === 'numeric' ? 'kit.email_code.hint_numeric' : 'kit.email_code.hint_alphanumeric')}
          error={codeError || undefined}
          oncode={() => (codeError = '')}
          autofocus={serverFocus === 'input' || undefined}
        />
        <Button type="submit" tone="primary" aria-disabled={locked}>{ui.t('kit.email_code.submit')}</Button>
      </form>
    {/if}
    <form class="kit-email-confirm__form" method="POST" action={actions.request ?? '?/request'} onsubmit={request}>
      {#if page}
        <input type="hidden" name="csrf" value={page.csrf} />
        <input type="hidden" name="requestId" value={page.requestIds.request} />
      {/if}
      <Button type="submit" tone={outcome === 'start' || outcome === 'spent' ? 'primary' : 'neutral'} aria-disabled={locked || remaining > 0} aria-describedby={failure ? `${id}-error` : undefined}>{resendLabel}</Button>
    </form>
  {/if}
  <Feedback id="{id}-error" error={errorText} code={failure?.error ? traceOf(failure.error) : undefined} status={statusText} />
  {#if footer}{@render footer(context)}{/if}
</div>

<style>
  .kit-email-confirm {
    box-sizing: border-box;
    width: min(var(--kit-dialog-width), 100%);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-email-confirm__title {
    margin: 0 0 var(--kit-space-4);
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-email-confirm__title:focus {
    outline: none;
  }
  .kit-email-confirm__text {
    margin: 0 0 var(--kit-space-4);
  }
  .kit-email-confirm__form {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
    margin: 0 0 var(--kit-space-4);
  }
</style>
