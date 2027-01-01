<script lang="ts">
  import './theme.css';
  import { onDestroy, onMount, tick } from 'svelte';
  import { getUiContext } from './context.js';
  import { ceremonyErrorMessage, errorCode, isOutcomeUnknown, traceOf, type CeremonyAuthState } from './ceremony.js';
  import { runAction } from './confirm.js';
  import { accountChangeRequest } from './stepup.js';
  import Button from './Button.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import type { ChangePasswordProps, ChangePasswordResult } from './props.js';

  // The password form of a signed-in person, a forced change included: the current password and the new one, sent to the
  // BFF's `/password/change`. The host always checks the current password. Where it also wants a second factor for an
  // account change (`FreshFactor`), the provider's step-up asks for it before anything is sent, and again when the host
  // refuses. The person closing it sends nothing more. Both passwords go after every attempt that was sent.
  let { client, initialState, title, headingLevel = 2, onChanged, passwordSuffix, class: className }: ChangePasswordProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);

  type Secret = 'currentPassword' | 'newPassword';
  const empty = () => ({ currentPassword: '', newPassword: '' });
  const hidden = () => ({ currentPassword: false, newPassword: false });

  let read = $state<CeremonyAuthState>();
  let settled = $state(false);
  let mounted = $state(false);
  let pending = $state(false);
  let done = $state<ChangePasswordResult | undefined>();
  let values = $state(empty());
  // A password shows as text: only a product's `passwordSuffix` turns it on.
  let visible = $state(hidden());
  let missing = $state(hidden());
  let failure = $state<{ error: unknown } | undefined>();
  // The failure the person edited a password after: the fields no longer point at it, the failure line stays.
  let edited = $state<{ error: unknown }>();
  let heading = $state<HTMLElement>();
  let form = $state<HTMLFormElement>();
  let destroyed = false;

  const current = $derived(read ?? initialState);
  const identity = $derived(current?.status === 'authenticated' ? current.identity : undefined);
  const policy = $derived(identity?.password?.policy);
  const locked = $derived(pending || !mounted || !api);
  const code = $derived(errorCode(failure?.error) ?? '');
  // Which password the failure is about, for the field that points at it.
  const wrong = $derived<Secret | undefined>(
    failure === undefined || edited === failure
      ? undefined
      : code === 'Authentication.InvalidCredentials'
        ? 'currentPassword'
        : code === 'Authentication.PasswordPolicy' || code === 'Bff.PasswordTooLong'
          ? 'newPassword'
          : undefined,
  );
  const errorText = $derived.by(() => {
    if (!failure) return '';
    const own = code === 'Authentication.InvalidCredentials' ? 'kit.change_password.wrong_current' : isOutcomeUnknown(failure.error) ? 'kit.change_password.unknown' : undefined;
    return own ? (ui.known(failure.error) ?? ui.t(own)) : ceremonyErrorMessage(ui, failure.error);
  });
  const statusText = $derived(done ? ui.t(done.otherSessionsRevoked ? 'kit.change_password.done_others' : 'kit.change_password.done') : pending ? ui.t('kit.confirm.working') : '');

  onMount(() => {
    mounted = true;
    void refresh().then(() => (settled = true));
  });
  onDestroy(() => {
    destroyed = true;
    values = empty();
  });

  async function refresh() {
    try {
      const state = await api?.state();
      // A state that could not be read says nothing of the person: what the page knew stays.
      if (state && !destroyed && (state.status !== 'unavailable' || !current)) read = state;
    } catch {
      // The state the page was given stays; the host decides when the form is sent.
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (locked) return;
    missing = { currentPassword: values.currentPassword === '', newPassword: values.newPassword === '' };
    if (missing.currentPassword || missing.newPassword) {
      await tick();
      form?.querySelector<HTMLInputElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    // Hidden while the answer is awaited, so a password manager sees two password fields.
    visible = hidden();
    pending = true;
    failure = undefined;
    const handler = ui.stepUp;
    const body = { ...values };
    const forced = identity?.password?.changeRequired === true ? identity.session.id : undefined;
    let sent = false;
    await tick();
    try {
      const request = accountChangeRequest(read ?? initialState);
      if (request && handler && (await handler(request)) !== true) return;
      if (destroyed) return;
      sent = true;
      const change = identity?.accountChange !== undefined;
      const outcome = await runAction(() => (destroyed ? Promise.reject(new DOMException('The form is gone.', 'AbortError')) : api!.operation<Record<string, unknown>>('/password/change', body)), {
        stepUp: handler ? (asked) => handler(change ? { ...asked, purpose: 'accountChange' } : asked) : undefined,
      });
      if (destroyed) return;
      if (outcome.status === 'failed') throw outcome.error;
      const answer = outcome.value as { state?: CeremonyAuthState | null; value?: Record<string, unknown> };
      const others = answer.value?.otherSessionsRevoked;
      done = { restrictionLifted: answer.value?.restrictionLifted === true, otherSessionsRevoked: others === true || (typeof others === 'number' && others > 0) };
      if (answer.state) read = answer.state;
    } catch (error) {
      if (destroyed) return;
      if (isOutcomeUnknown(error)) {
        await refresh();
        if (destroyed) return;
        // The answer was lost, but the same session no longer has to change its password: the change was made. The host
        // lifts the restriction after that, so the session can still be a restricted one.
        if (forced !== undefined && identity?.session.id === forced && identity.password?.changeRequired === false) done = { restrictionLifted: identity.session.restriction == null, otherSessionsRevoked: false };
      }
      if (!done) failure = { error };
      await tick();
      if (!done) form?.querySelector<HTMLInputElement>(wrong === 'newPassword' ? '[autocomplete="new-password"]' : '[autocomplete="current-password"]')?.focus();
    } finally {
      // The passwords are secrets: they go after every attempt that was sent, once it is answered, so that a password
      // manager still finds them while it decides what to keep.
      if (sent) values = empty();
      pending = false;
    }
    if (!done) return;
    await tick();
    heading?.focus();
    onChanged?.(done);
  }

  const Heading = $derived(`h${headingLevel}` as 'h2');
  const rule = $derived(policy ? ui.t('kit.auth.password_rule', { min: policy.minimumLength, max: policy.maximumLength }) : undefined);
</script>

{#snippet secret(name: Secret, label: string, autocomplete: 'current-password' | 'new-password', hint?: string)}
  {#snippet reveal()}{@render passwordSuffix?.({ name, visible: visible[name], toggle: () => (visible[name] = !visible[name]), setVisible: (value: boolean) => (visible[name] = value) })}{/snippet}
  <Field
    {label}
    name="{id}-{name}"
    type={passwordSuffix && visible[name] ? 'text' : 'password'}
    bind:value={values[name]}
    {autocomplete}
    {hint}
    maxlength={name === 'newPassword' ? policy?.maximumLength : undefined}
    error={missing[name] ? ui.t('kit.error.required') : undefined}
    aria-describedby={wrong === name ? `${id}-error` : undefined}
    oninput={() => ((missing[name] = false), (edited = failure))}
    suffix={passwordSuffix ? reveal : undefined}
  />
{/snippet}

<section class={['kit-change-password', className]} aria-labelledby="{id}-title" aria-busy={pending}>
  <svelte:element this={Heading} id="{id}-title" bind:this={heading} tabindex="-1" class="kit-change-password__title">{title ?? ui.t('kit.change_password.title')}</svelte:element>
  {#if done}
    <!-- The status below says it. -->
  {:else if current && !identity}
    <p class="kit-change-password__text">{ui.t(current.status === 'unavailable' ? 'kit.error.generic' : 'kit.error.sign_in_required')}</p>
  {:else if identity && !identity.factors.password}
    <p class="kit-change-password__text">{ui.t('kit.change_password.none')}</p>
  {:else if mounted && (identity || settled)}
    {#if identity?.password?.changeRequired}<p class="kit-change-password__notice" role="note">{ui.t('kit.change_password.required')}</p>{/if}
    <form class="kit-change-password__form" method="POST" bind:this={form} onsubmit={submit}>
      {@render secret('currentPassword', ui.t('kit.change_password.current'), 'current-password')}
      {@render secret('newPassword', ui.t('kit.auth.new_password'), 'new-password', rule)}
      <Button type="submit" tone="primary" aria-disabled={locked}>{ui.t('kit.change_password.submit')}</Button>
    </form>
  {/if}
  <Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={statusText} />
</section>

<style>
  .kit-change-password {
    box-sizing: border-box;
    width: min(var(--kit-dialog-width), 100%);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-change-password__title {
    margin: 0 0 var(--kit-space-3);
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-change-password__title:focus {
    outline: none;
  }
  .kit-change-password__form {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-change-password__form > :global(.kit-field) {
    align-self: stretch;
  }
  .kit-change-password__text {
    margin: 0;
  }
  .kit-change-password__notice {
    margin: 0 0 var(--kit-space-3);
    padding: var(--kit-space-3) var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-warning);
    border-radius: var(--kit-radius);
    background: var(--kit-color-warning-surface);
    color: var(--kit-color-warning);
  }
</style>
