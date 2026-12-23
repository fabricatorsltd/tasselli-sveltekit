<script lang="ts">
  import './theme.css';
  import { onMount, tick } from 'svelte';
  import { getUiContext } from './context.js';
  import { ceremonyErrorMessage, errorCode, traceOf } from './ceremony.js';
  import { takeLinkToken } from './link.js';
  import Button from './Button.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import type { LinkPasswordOutcome, LinkPasswordProps } from './props.js';

  // The page an emailed password link opens: a password reset, or a registration finished with a password. Opening it
  // sends nothing. The token comes from the fragment, leaves the address bar at once and goes to the BFF, with the
  // password, only when the person submits. A refused link, a refused write and an unknown outcome each end the page:
  // the link cannot be used again, so the person asks for new instructions instead of trying it twice.
  let {
    client,
    operation = '/password-reset/complete',
    passwordField = 'newPassword',
    token = $bindable(''),
    tokenParameter = 'token',
    validateToken,
    rule: givenRule,
    title,
    headingLevel = 1,
    onDone,
    header,
    passwordSuffix,
    footer,
    class: className,
  }: LinkPasswordProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);

  const ends: Readonly<Record<string, 'invalid' | 'refused' | 'unknown'>> = {
    'Authentication.InvalidProof': 'invalid',
    'Bff.InvalidInput': 'invalid',
    'Authentication.PasswordWriteRefused': 'refused',
    'Bff.OutcomeUnknown': 'unknown',
    'Bff.ResponseInterrupted': 'unknown',
  };

  let mounted = $state(false);
  let pending = $state(false);
  let password = $state('');
  // The password shows as text: only a product's `passwordSuffix` turns it on.
  let visible = $state(false);
  let missing = $state(false);
  let settled = $state<'done' | 'invalid' | 'refused' | 'unknown' | undefined>();
  let failure = $state<{ error: unknown } | undefined>();
  // The failure the person edited the password after: the field no longer points at it, the failure line stays.
  let edited = $state<{ error: unknown }>();
  let readRule = $state<{ min: number; max: number } | undefined>();
  let heading = $state<HTMLElement>();

  const rule = $derived(givenRule ?? readRule);
  const outcome = $derived<LinkPasswordOutcome>(settled ?? (mounted && !token ? 'missing' : 'ready'));
  const locked = $derived(pending || !mounted || !api);
  const context = $derived({ outcome, busy: pending });
  // The password, not the link, was refused: the field points at the reason and the link stays for another password.
  const policyRefused = $derived(['Authentication.PasswordPolicy', 'Bff.PasswordTooLong'].includes(errorCode(failure?.error) ?? ''));
  const errorText = $derived.by(() => {
    if (outcome === 'invalid') return ui.t('kit.link_password.invalid');
    if (outcome === 'refused') return ui.t('kit.link_password.refused');
    if (outcome === 'unknown') return ui.t('kit.link_password.unknown');
    if (outcome === 'missing') return ui.t('kit.link_password.missing');
    return failure ? ceremonyErrorMessage(ui, failure.error) : '';
  });
  const statusText = $derived(outcome === 'done' ? ui.t('kit.link_password.done') : pending ? ui.t('kit.confirm.working') : '');

  onMount(() => {
    if (!token) token = takeLinkToken(tokenParameter);
    if (token && validateToken && !validateToken(token)) {
      token = '';
      settled = 'invalid';
    }
    mounted = true;
  });

  // The rule hint, when the product gives none: the BFF's policy read. Without it the form still works.
  $effect(() => {
    if (givenRule || readRule || !api || outcome !== 'ready') return;
    void api
      .get<{ value?: { minimumLength?: unknown; maximumLength?: unknown } }>(`${ui.apiBase}/password-policy`)
      .then((answer) => {
        const { minimumLength, maximumLength } = answer?.value ?? {};
        if (typeof minimumLength === 'number' && typeof maximumLength === 'number') readRule = { min: minimumLength, max: maximumLength };
      })
      .catch(() => {});
  });

  $effect(() => {
    if (settled) void tick().then(() => heading?.focus());
  });

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (locked || outcome !== 'ready') return;
    missing = password === '';
    if (missing) return;
    // The password is hidden while the answer is awaited, and a password manager sees a password field.
    visible = false;
    pending = true;
    failure = undefined;
    try {
      const answer = await api!.operation(operation, { token, [passwordField]: password });
      token = '';
      settled = 'done';
      onDone?.(answer.value);
    } catch (error) {
      const end = ends[errorCode(error) ?? ''];
      if (end) {
        token = '';
        settled = end;
      } else failure = { error };
    } finally {
      // The password is a secret: it goes after every attempt. The token stays only for a retry the link allows.
      password = '';
      visible = false;
      pending = false;
    }
  }

  const Heading = $derived(`h${headingLevel}` as 'h1');
</script>

{#snippet passwordReveal()}{@render passwordSuffix?.({ name: 'newPassword', visible, toggle: () => (visible = !visible), setVisible: (value: boolean) => (visible = value) })}{/snippet}

<svelte:head>
  <!-- The page holds a token until it is sent: no address it links to learns where the person came from. -->
  <meta name="referrer" content="no-referrer" />
</svelte:head>

<div class={['kit-link-password', className]} aria-busy={pending}>
  {#if header}{@render header(context)}{/if}
  <svelte:element this={Heading} bind:this={heading} tabindex="-1" class="kit-link-password__title">{title ?? ui.t('kit.link_password.title')}</svelte:element>
  {#if outcome === 'ready'}
    {#if mounted}
      <form class="kit-link-password__form" method="POST" onsubmit={submit}>
        <p class="kit-link-password__text">{ui.t('kit.link_password.text')}</p>
        <Field
          label={ui.t('kit.auth.new_password')}
          name="{id}-password"
          type={passwordSuffix && visible ? 'text' : 'password'}
          bind:value={password}
          autocomplete="new-password"
          maxlength={rule?.max}
          hint={rule ? ui.t('kit.auth.password_rule', { min: rule.min, max: rule.max }) : undefined}
          error={missing ? ui.t('kit.error.required') : undefined}
          aria-describedby={policyRefused && edited !== failure ? `${id}-error` : undefined}
          oninput={() => ((missing = false), (edited = failure))}
          suffix={passwordSuffix ? passwordReveal : undefined}
        />
        <Button type="submit" tone="primary" aria-disabled={locked}>{ui.t('kit.link_password.submit')}</Button>
      </form>
    {:else}
      <p class="kit-link-password__text">{ui.t('kit.link_password.text')}</p>
      <noscript><p class="kit-link-password__text">{ui.t('kit.link_password.no_script')}</p></noscript>
    {/if}
  {/if}
  <Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={statusText} />
  {#if footer}{@render footer(context)}{/if}
</div>

<style>
  .kit-link-password {
    box-sizing: border-box;
    width: min(var(--kit-dialog-width), 100%);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-link-password__title {
    margin: 0 0 var(--kit-space-4);
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-link-password__title:focus {
    outline: none;
  }
  .kit-link-password__form {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-link-password__form > :global(.kit-field) {
    align-self: stretch;
  }
  .kit-link-password__text {
    margin: 0;
  }
</style>
