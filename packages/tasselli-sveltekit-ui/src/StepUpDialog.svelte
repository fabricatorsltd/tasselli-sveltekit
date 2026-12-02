<script lang="ts">
  import './theme.css';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { ceremonyErrorMessage, isExpiredFlow, traceOf } from './ceremony.js';
  import { isPasskeyFailure, passkeyFailureKey, supportsPasskeys } from './passkeys.js';
  import { tabbables } from './focus.js';
  import { beginTotp, completeTotp, stepUpMethods, verifyWithPasskey, verifyWithPassword, type StepUpMethod } from './stepup.js';
  import Button from './Button.svelte';
  import Choice from './Choice.svelte';
  import Dialog from './Dialog.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import type { StepUpDialogProps } from './props.js';

  // The verification a write asks for: a password, a passkey or an authenticator code, as the authentication state
  // allows. The BFF holds the proof; this dialog only learns that the verification worked. Mounted inside a
  // `UiProvider` it registers as the provider's step-up handler, so a ConfirmDialog refused for a step-up opens it.
  let { client, open = $bindable(false), title, description, register = true, onVerified, onCancel, passwordSuffix, class: className }: StepUpDialogProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);

  let phase = $state<'loading' | 'choose' | 'code'>('loading');
  let methods = $state<StepUpMethod[]>([]);
  let method = $state('');
  // The request being answered asks for the first factor: only the password is offered.
  let primary = $state(false);
  let password = $state('');
  // The password shows as text: only a product's `passwordSuffix` turns it on.
  let visible = $state(false);
  let code = $state('');
  let pending = $state(false);
  let failure = $state<{ error: unknown } | undefined>();
  let missing = $state(false);
  let body = $state<HTMLElement>();
  let verified = false;
  let waiting: ((value: boolean) => void) | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let generation = 0;
  let destroyed = false;

  const errorText = $derived(failure ? (isPasskeyFailure(failure.error) ? ui.t(passkeyFailureKey(failure.error)) : ceremonyErrorMessage(ui, failure.error)) : '');
  const statusText = $derived(phase === 'loading' ? ui.t('kit.stepup.loading') : pending ? ui.t('kit.confirm.working') : '');
  const labels = $derived<Record<StepUpMethod, string>>({ password: ui.t('kit.auth.method_password'), passkey: ui.t('kit.auth.method_passkey'), totp: ui.t('kit.auth.method_totp') });

  export function show() {
    open = true;
  }
  export function close() {
    open = false;
  }

  /** Opens the dialog and answers whether the person verified. Requests take turns: each proof is used once. */
  export function run(request: { factor?: 'primary' } = {}): Promise<boolean> {
    const next = queue.then(
      () =>
        new Promise<boolean>((resolve) => {
          // A dialog that is gone cannot verify anyone: the requests still in line answer false at once.
          if (destroyed) return resolve(false);
          waiting = resolve;
          primary = request.factor === 'primary';
          open = true;
        }),
    );
    queue = next;
    return next;
  }

  onMount(() => (register ? ui.registerStepUp((request) => run(request)) : undefined));

  // Unmounted while a request waits (the page changed, the product removed it): the caller hears "not verified", so a
  // ConfirmDialog behind it stops working and shows the step-up message instead of waiting for ever.
  onDestroy(() => {
    destroyed = true;
    generation++;
    const settle = waiting;
    waiting = undefined;
    settle?.(false);
  });

  async function begin() {
    const mine = ++generation;
    verified = false;
    failure = undefined;
    password = '';
    visible = false;
    code = '';
    pending = false;
    missing = false;
    methods = [];
    method = '';
    phase = 'loading';
    try {
      if (!api) throw new TypeError('StepUpDialog needs a client: pass `client` or give the UiProvider one.');
      const state = await api.state();
      if (mine !== generation) return;
      methods = stepUpMethods(state, { passkeys: supportsPasskeys() }).filter((value) => !primary || value === 'password');
      method = methods[0] ?? '';
    } catch (error) {
      if (mine !== generation) return;
      failure = { error };
    }
    phase = 'choose';
  }

  // Opening starts over; the effect does not track what `begin` reads.
  $effect(() => {
    if (open) untrack(() => void begin());
    else generation++;
  });

  // Focus follows the step: from the loading text to the first control, and from the choice to the code field.
  $effect(() => {
    if (phase === 'loading' || !open) return;
    void tick().then(() => {
      if (!body || !open) return;
      const target = body.querySelector<HTMLElement>('[data-kit-initial]') ?? tabbables(body)[0];
      target?.focus();
    });
  });

  function finish() {
    verified = true;
    failure = undefined;
    open = false;
    onVerified?.();
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (pending || phase === 'loading' || !api || !method) return;
    // An empty field is the person's to fill in: say so beside it, send nothing.
    if ((phase === 'code' && code.trim() === '') || (phase === 'choose' && method === 'password' && password === '')) {
      missing = true;
      return;
    }
    missing = false;
    // The password is hidden while the answer is awaited, and a password manager sees a password field.
    visible = false;
    pending = true;
    failure = undefined;
    try {
      if (phase === 'code') {
        await completeTotp(api, code);
        finish();
      } else if (method === 'password') {
        await verifyWithPassword(api, password);
        finish();
      } else if (method === 'passkey') {
        await verifyWithPasskey(api);
        finish();
      } else {
        await beginTotp(api);
        phase = 'code';
      }
    } catch (error) {
      failure = { error };
      if (method === 'password') {
        password = '';
        visible = false;
      }
      // A step that expired is over: the person chooses again.
      if (phase === 'code' && isExpiredFlow(error)) {
        phase = 'choose';
        code = '';
      }
    } finally {
      pending = false;
    }
  }

  function closed() {
    const ok = verified;
    verified = false;
    primary = false;
    password = '';
    visible = false;
    code = '';
    const settle = waiting;
    waiting = undefined;
    if (!ok) onCancel?.();
    settle?.(ok);
  }
</script>

{#snippet passwordReveal()}{@render passwordSuffix?.({ name: 'password', visible, toggle: () => (visible = !visible), setVisible: (value: boolean) => (visible = value) })}{/snippet}

<Dialog bind:open title={title ?? ui.t('kit.stepup.title')} description={primary ? ui.t('kit.stepup.primary_description') : (description ?? ui.t('kit.stepup.description'))} describedby="{id}-error" dismissible={!pending} closeButton={!pending} onclose={closed} class={className}>
  <div bind:this={body}>
    <form id="{id}-form" class="kit-stepup" onsubmit={submit}>
      {#if phase === 'code'}
        <Field label={ui.t('kit.auth.code_totp')} name="{id}-code" bind:value={code} autocomplete="one-time-code" inputmode="numeric" maxlength={16} error={missing ? ui.t('kit.error.required') : undefined} oninput={() => (missing = false)} data-kit-initial />
        <Button small class="kit-stepup__other" onclick={() => ((phase = 'choose'), (code = ''), (failure = undefined), (missing = false))}>{ui.t('kit.stepup.different_method')}</Button>
      {:else if phase === 'choose'}
        {#if methods.length === 0}
          {#if !failure}<p class="kit-stepup__none">{ui.t('kit.stepup.no_methods')}</p>{/if}
        {:else}
          {#if methods.length > 1}
            <Choice legend={ui.t('kit.stepup.method_legend')} options={methods.map((value) => ({ value, label: labels[value] }))} bind:value={method} locked={pending} />
          {/if}
          {#if method === 'password'}
            <Field label={ui.t('kit.auth.password')} name="{id}-password" type={passwordSuffix && visible ? 'text' : 'password'} bind:value={password} autocomplete="current-password" error={missing ? ui.t('kit.error.required') : undefined} oninput={() => (missing = false)} suffix={passwordSuffix ? passwordReveal : undefined} data-kit-initial />
          {:else if method === 'passkey'}
            <p class="kit-stepup__hint">{ui.t('kit.stepup.passkey_hint')}</p>
          {:else if method === 'totp'}
            <p class="kit-stepup__hint">{ui.t('kit.stepup.totp_hint')}</p>
          {/if}
        {/if}
      {/if}
    </form>
    <Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={statusText} />
  </div>
  {#snippet footer()}
    <Button aria-disabled={pending} onclick={() => !pending && (open = false)}>{ui.t('kit.confirm.cancel')}</Button>
    <Button type="submit" form="{id}-form" tone="primary" aria-disabled={pending || phase === 'loading' || methods.length === 0}>{ui.t('kit.auth.verify')}</Button>
  {/snippet}
</Dialog>

<style>
  .kit-stepup {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-stepup > :global(.kit-field) {
    align-self: stretch;
  }
  .kit-stepup__hint,
  .kit-stepup__none {
    margin: 0;
    color: var(--kit-color-text-muted);
  }
</style>
