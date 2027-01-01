<script lang="ts">
  import './theme.css';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { ceremonyErrorMessage, isExpiredFlow, reauthenticationRefusal, traceOf, type CeremonyAuthState } from './ceremony.js';
  import { isPasskeyFailure, passkeyFailureKey, supportsPasskeys } from './passkeys.js';
  import { tabbables } from './focus.js';
  import { accountChangeOf, beginProviderVerification, beginTotp, completeProviderVerification, completeTotp, currentReturnPath, hasProviderReturn, holdsFreshProof, holdsSecondFactor, providerVerificationPath, secondFactorFirst, stepUpMethods, stepUpProviders, takeProviderReturn, verifyWithPasskey, verifyWithPassword, type AccountChangeNeed } from './stepup.js';
  import ApprovalPanel from './ApprovalPanel.svelte';
  import Button from './Button.svelte';
  import Choice from './Choice.svelte';
  import Dialog from './Dialog.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import type { StepUpRequest } from './context.js';
  import type { StepUpDialogProps } from './props.js';

  // The verification a write asks for: a password, a passkey, an authenticator code or an approval in the app, as the
  // authentication state allows, or a provider the product serves (Tasselli 0.33), which takes the browser away and back. The BFF holds the
  // proof; this dialog only learns that the verification worked. Mounted inside a `UiProvider` it registers as the
  // provider's step-up handler, so a ConfirmDialog refused for a step-up opens it.
  let {
    client,
    open = $bindable(false),
    title,
    description,
    register = true,
    reauthenticationProviders = [],
    providerLabel = (provider: string) => provider,
    providerPath = providerVerificationPath,
    navigate = (url: string) => window.location.assign(url),
    onVerified,
    onCancel,
    passwordSuffix,
    class: className,
  }: StepUpDialogProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);

  let phase = $state<'loading' | 'choose'>('loading');
  // `password`, `passkey`, `totp`, `deviceKeyApproval`, or `provider:<id>` for a provider verification.
  let methods = $state<string[]>([]);
  let method = $state('');
  // The request being answered asks for the first factor: only the password and the providers are offered.
  let primary = $state(false);
  // What the request's asker resumes after a provider verification, and the session the state named.
  let resume: StepUpRequest['resume'];
  let session: string | undefined;
  // The methods the request accepts (an action confirmation names those that meet its assurance); none: all.
  let limit: StepUpRequest['methods'];
  // The refusal being answered: it can say that only a second factor serves the write.
  let asked: unknown;
  // The confirmable write an approval is begun for: the app shows it, and the host takes the approval for nothing else.
  let action = $state<string | undefined>();
  // An account change (Tasselli 0.36): the step-up begins with that purpose, at the level and with the methods the
  // request or its refusal names. `nowhere` says why no method is left for it: the factor is a device key in an app
  // (`elsewhere`), a passkey is needed and this browser cannot run one (`passkey`), or no other reason is known.
  let change = $state<AccountChangeNeed | undefined>();
  let nowhere = $state<'elsewhere' | 'passkey' | 'unavailable' | undefined>();
  const noneKeys = { elsewhere: 'kit.stepup.account_change_elsewhere', passkey: 'kit.stepup.account_change_passkey', unavailable: 'kit.stepup.account_change_unavailable' } as const;
  // A provider verification took the page away: the controls stay locked until it leaves.
  let leaving = $state(false);
  // The failure of a provider verification finished after the page came back, shown once the dialog opens.
  let carried: { error: unknown } | undefined;
  let password = $state('');
  // The password shows as text: only a product's `passwordSuffix` turns it on.
  let visible = $state(false);
  let code = $state('');
  // The authenticator challenge, begun as soon as the authenticator is the method on screen, so the field shows with its
  // instruction and the first Verify sends the code. Dropped when the dialog closes or the challenge expired.
  let totpStart: Promise<void> | undefined;
  let pending = $state(false);
  let failure = $state<{ error: unknown } | undefined>();
  let missing = $state(false);
  let body = $state<HTMLElement>();
  let verified = false;
  let waiting: ((value: boolean) => void) | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let generation = 0;
  // The generation of the dialog's current opening, for an approval that arrives late.
  let opening = $state(0);
  // The person changed the method since the dialog opened.
  let moved = $state(false);
  let destroyed = false;

  const errorText = $derived(failure ? (isPasskeyFailure(failure.error) ? ui.t(passkeyFailureKey(failure.error)) : ceremonyErrorMessage(ui, failure.error)) : '');
  const statusText = $derived(phase === 'loading' ? ui.t('kit.stepup.loading') : pending || leaving ? ui.t('kit.confirm.working') : '');
  const labels = $derived<Record<string, string>>({ password: ui.t('kit.auth.method_password'), passkey: ui.t('kit.auth.method_passkey'), totp: ui.t('kit.auth.method_totp'), deviceKeyApproval: ui.t('kit.auth.method_approval') });
  const labelOf = (value: string) => (value.startsWith('provider:') ? ui.t('kit.stepup.method_provider', { provider: providerLabel(value.slice(9)) }) : (labels[value] ?? value));
  const pickedProvider = $derived(method.startsWith('provider:') ? method.slice(9) : undefined);

  export function show() {
    open = true;
  }
  export function close() {
    open = false;
  }

  /** Opens the dialog and answers whether the person verified. Requests take turns: each proof is used once. */
  export function run(request: Pick<StepUpRequest, 'factor' | 'resume' | 'methods' | 'originalRequestId' | 'purpose' | 'accountChange'> = {}): Promise<boolean> {
    return ask(request).then((answer) => answer === true);
  }

  // The handler behind `run`. A primary request with `resume` (an asker that can go on without a proof) that no method
  // here can serve answers undefined without opening, so the asker goes on as it would without a dialog.
  function ask(request: Pick<StepUpRequest, 'factor' | 'resume' | 'methods' | 'originalRequestId' | 'purpose' | 'accountChange'> & { error?: unknown }): Promise<boolean | undefined> {
    const next = queue.then(async () => {
      // A dialog that is gone cannot verify anyone: the requests still in line answer false at once.
      if (destroyed) return false;
      // An account change asked by the request or by its refusal, whose level and methods win.
      const refused = accountChangeOf(request.error);
      const need = request.purpose === 'accountChange' || refused ? { ...request.accountChange, ...refused } : undefined;
      // A proof the BFF still holds serves this request: no dialog, and no second trip to a provider. A request that names
      // its methods knows the assurance it needs, which a held proof is not judged against here: the host decides.
      if (!request.methods?.length && (await provenAlready({ ...(request.factor ? { factor: request.factor } : {}), ...(need ? { purpose: 'accountChange' as const } : {}) }))) return true;
      if (request.factor === 'primary' && request.resume && !(await servesPrimary())) return undefined;
      return new Promise<boolean>((resolve) => {
        if (destroyed) return resolve(false);
        waiting = resolve;
        primary = request.factor === 'primary';
        resume = request.resume;
        limit = request.methods?.length ? request.methods : undefined;
        asked = request.error;
        action = request.originalRequestId;
        change = need;
        open = true;
      });
    });
    queue = next;
    return next;
  }

  // Whether the BFF holds a fresh proof that serves the request (Kit 0.4.3 states say so). A state that cannot be read
  // says no, and the dialog opens as before.
  async function provenAlready(request: { factor?: 'primary'; purpose?: 'accountChange' }): Promise<boolean> {
    if (!api) return false;
    try {
      return holdsFreshProof(await api.state(), request);
    } catch {
      return false;
    }
  }

  // Whether the first factor can be proven here: a password, or a provider this dialog serves. A state that cannot be
  // read opens the dialog, which shows why.
  async function servesPrimary(): Promise<boolean> {
    if (!api) return true;
    try {
      const state = await api.state();
      return stepUpMethods(state, { passkeys: false }).includes('password') || stepUpProviders(state, reauthenticationProviders).length > 0;
    } catch {
      return true;
    }
  }

  onMount(() => {
    void returned();
    return register ? ui.registerStepUp((request) => ask(request)) : undefined;
  });

  // Back from a provider verification this dialog began for a plain request (an asker that resumes reads its own
  // marker): the BFF turns the provider's answer into a held proof, and the person runs the action again while it
  // lives. A failure opens the dialog on it. Without a marker of its own the state is not even read.
  async function returned() {
    if (reauthenticationProviders.length === 0 || !api || !hasProviderReturn('plain')) return;
    let state: CeremonyAuthState;
    try {
      state = await api.state();
    } catch {
      return;
    }
    const back = destroyed ? undefined : takeProviderReturn(state.status === 'authenticated' ? state.identity.session.id : undefined, 'plain');
    if (!back) return;
    // The provider refused (or the person cancelled there): its own code, and no completion that could only say expired.
    const refused = reauthenticationRefusal(state);
    if (refused) {
      carried = { error: refused };
      open = true;
      return;
    }
    try {
      await completeProviderVerification(api, back.purpose === 'accountChange' ? 'accountChange' : undefined);
      onVerified?.();
    } catch (error) {
      if (destroyed) return;
      carried = { error };
      open = true;
    }
  }

  // Unmounted while a request waits (the page changed, the product removed it): the caller hears "not verified", so a
  // ConfirmDialog behind it stops working and shows the step-up message instead of waiting for ever.
  onDestroy(() => {
    destroyed = true;
    generation++;
    const settle = waiting;
    waiting = undefined;
    settle?.(false);
  });

  // Begins the authenticator challenge once; a failure is shown and lets the next Verify begin it again.
  function startTotp(): Promise<void> {
    if (totpStart) return totpStart;
    const mine = generation;
    const started = beginTotp(api!, change ? 'accountChange' : undefined).catch((error: unknown) => {
      if (mine === generation && totpStart === started) {
        totpStart = undefined;
        if (!pending) failure = { error };
      }
      throw error;
    });
    started.catch(() => {});
    totpStart = started;
    return started;
  }

  async function begin() {
    const mine = ++generation;
    opening = mine;
    moved = false;
    totpStart = undefined;
    verified = false;
    failure = undefined;
    password = '';
    visible = false;
    code = '';
    pending = false;
    missing = false;
    methods = [];
    method = '';
    nowhere = undefined;
    phase = 'loading';
    try {
      if (!api) throw new TypeError('StepUpDialog needs a client: pass `client` or give the UiProvider one.');
      const state = await api.state();
      if (mine !== generation) return;
      session = state.status === 'authenticated' ? state.identity.session.id : undefined;
      const providers = stepUpProviders(state, reauthenticationProviders).map((provider) => `provider:${provider}`);
      // Both kinds of the first factor are `primary` to a request that names its methods.
      const allowed = (value: string) => !limit || limit.includes(value === 'password' || value.startsWith('provider:') ? 'primary' : (value as 'totp' | 'passkey' | 'deviceKeyApproval'));
      methods = [...stepUpMethods(state, { passkeys: supportsPasskeys() }).filter((value) => !primary || value === 'password'), ...providers].filter(allowed);
      if (change) {
        // Only a subject without a factor proves an account change with the first factor; a passkey alone reaches
        // phishingResistant; the host's own list, when it gave one, narrows the factors further.
        // Without a level from the host: the first factor for a person without a factor, else a second one.
        const level = change.level ?? (state.status === 'authenticated' && holdsSecondFactor(state.identity) ? 'multiFactor' : 'primary');
        const named: readonly string[] | undefined = change.methods;
        methods = methods.filter((value) => (value === 'password' || value.startsWith('provider:') ? level === 'primary' : (level !== 'phishingResistant' || value === 'passkey') && (!named || named.includes(value))));
        // The host names no method for a passkey whose only passkeys are not user-verified, or a policy without TOTP and
        // passkey, too: only the state's device key hint says the factor is in an app.
        const elsewhere = state.status === 'authenticated' && state.identity.mfa.factorElsewhere === true;
        if (methods.length === 0 && level !== 'primary') nowhere = named?.length === 0 && elsewhere ? 'elsewhere' : level === 'phishingResistant' && !supportsPasskeys() ? 'passkey' : 'unavailable';
      }
      if (!primary && secondFactorFirst(state, asked)) {
        const first = (value: string) => value === 'password' || value.startsWith('provider:');
        methods = [...methods.filter((value) => !first(value)), ...methods.filter(first)];
      }
      method = methods[0] ?? '';
    } catch (error) {
      if (mine !== generation) return;
      failure = { error };
    }
    if (carried) {
      failure = carried;
      carried = undefined;
    }
    phase = 'choose';
  }

  // The authenticator is the method on screen: its challenge begins now, not on the first Verify.
  $effect(() => {
    if (open && phase === 'choose' && method === 'totp' && api) untrack(() => void startTotp());
  });

  // Opening starts over; the effect does not track what `begin` reads.
  $effect(() => {
    if (open) untrack(() => void begin());
    else generation++;
  });

  // Focus follows the step: from the loading text to the first control.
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

  // The approval runs by itself: nothing to submit, and the dialog can be closed while it waits. One that arrives after
  // the person picked another method still counts; one after the dialog closed does not.
  const approval = $derived(change ? { purpose: 'accountChange' as const } : action === undefined ? {} : { originalRequestId: action });
  const approvedIn = (mine: number) => () => {
    if (open && mine === generation) finish();
  };

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (method === 'deviceKeyApproval' || pending || leaving || phase === 'loading' || !api || !method) return;
    // An empty field is the person's to fill in: say so beside it, send nothing.
    if ((method === 'totp' && code.trim() === '') || (method === 'password' && password === '')) {
      missing = true;
      return;
    }
    missing = false;
    // The password is hidden while the answer is awaited, and a password manager sees a password field.
    visible = false;
    pending = true;
    failure = undefined;
    // What this opening asked for: an answer that arrives after the dialog closed or opened again says nothing of it.
    const mine = generation;
    const current = () => mine === generation;
    const begunFor = { session, resume };
    try {
      if (method === 'totp') {
        const entered = code;
        await startTotp();
        if (!current()) return;
        await completeTotp(api, entered);
        if (current()) finish();
      } else if (method === 'password') {
        await verifyWithPassword(api, password, change ? 'accountChange' : undefined);
        if (current()) finish();
      } else if (method === 'passkey') {
        await verifyWithPasskey(api, change ? { purpose: 'accountChange' } : {});
        if (current()) finish();
      } else if (pickedProvider !== undefined) {
        if (session === undefined) throw new TypeError('A provider verification needs a signed-in session.');
        // The Kit's own begin comes back to this page, query included; a product's own begin keeps its return page.
        const path = providerPath(pickedProvider);
        const here = path === providerVerificationPath(pickedProvider) ? currentReturnPath() : undefined;
        const target = await beginProviderVerification(api, pickedProvider, { session, path, ...(resume ? { resume } : {}), ...(here ? { returnPath: here } : {}), ...(change ? { purpose: 'accountChange' as const } : {}) });
        if (!current()) {
          takeProviderReturn(begunFor.session, begunFor.resume ? 'resume' : 'plain');
          return;
        }
        // The page is about to leave: the controls stay locked, so the person cannot start it twice. A navigation that
        // throws leaves nothing locked and no marker behind.
        leaving = true;
        try {
          navigate(target);
        } catch (error) {
          leaving = false;
          takeProviderReturn(session, resume ? 'resume' : 'plain');
          throw error;
        }
      }
    } catch (error) {
      if (!current()) return;
      failure = { error };
      if (method === 'password') {
        password = '';
        visible = false;
      }
      // A challenge that expired is over: the next Verify begins a new one for the next code.
      if (method === 'totp' && isExpiredFlow(error)) {
        totpStart = undefined;
        code = '';
      }
    } finally {
      if (current()) pending = false;
    }
  }

  function closed() {
    const ok = verified;
    verified = false;
    primary = false;
    resume = undefined;
    limit = undefined;
    asked = undefined;
    action = undefined;
    change = undefined;
    nowhere = undefined;
    // The body stays in the page while the dialog is closed: without a method an approval stops, and the next opening does
    // not begin one before it read the state.
    methods = [];
    method = '';
    phase = 'loading';
    password = '';
    visible = false;
    code = '';
    totpStart = undefined;
    const settle = waiting;
    waiting = undefined;
    if (!ok) onCancel?.();
    settle?.(ok);
  }
</script>

<!-- A page restored from the back/forward cache comes back with its controls locked: the leave did not happen. -->
<svelte:window onpageshow={(event) => event.persisted && (leaving = false)} />

{#snippet passwordReveal()}{@render passwordSuffix?.({ name: 'password', visible, toggle: () => (visible = !visible), setVisible: (value: boolean) => (visible = value) })}{/snippet}

<Dialog bind:open title={title ?? ui.t('kit.stepup.title')} description={primary ? ui.t(methods.some((value) => value.startsWith('provider:')) ? 'kit.stepup.primary_provider_description' : 'kit.stepup.primary_description') : (description ?? ui.t(change ? 'kit.stepup.account_change_description' : 'kit.stepup.description'))} describedby="{id}-error" dismissible={!pending && !leaving} closeButton={!pending && !leaving} onclose={closed} class={className}>
  <div bind:this={body}>
    <form id="{id}-form" class="kit-stepup" method="POST" onsubmit={submit}>
      {#if phase === 'choose'}
        {#if methods.length === 0}
          {#if !failure}<p class="kit-stepup__none">{ui.t(nowhere ? noneKeys[nowhere] : 'kit.stepup.no_methods')}</p>{/if}
        {:else}
          {#if methods.length > 1}
            <Choice legend={ui.t('kit.stepup.method_legend')} options={methods.map((value) => ({ value, label: labelOf(value) }))} bind:value={method} onchange={() => (moved = true)} locked={pending || leaving} />
          {/if}
          {#if method === 'password'}
            <Field label={ui.t('kit.auth.password')} name="{id}-password" type={passwordSuffix && visible ? 'text' : 'password'} bind:value={password} autocomplete="current-password" error={missing ? ui.t('kit.error.required') : undefined} oninput={() => (missing = false)} suffix={passwordSuffix ? passwordReveal : undefined} data-kit-initial />
          {:else if method === 'passkey'}
            <p class="kit-stepup__hint">{ui.t('kit.stepup.passkey_hint')}</p>
          {:else if method === 'totp'}
            <p class="kit-stepup__hint">{ui.t('kit.stepup.totp_hint')}</p>
            <Field label={ui.t('kit.auth.code_totp')} name="{id}-code" bind:value={code} autocomplete="one-time-code" inputmode="numeric" maxlength={16} error={missing ? ui.t('kit.error.required') : undefined} oninput={() => (missing = false)} data-kit-initial />
          {:else if method === 'deviceKeyApproval' && api}
            <ApprovalPanel client={api} operation="stepUp" purpose={approval} locked={pending} {moved} onrenew={() => (failure = undefined)} onapproved={approvedIn(opening)} onfailed={(error) => (failure = { error })} />
          {:else if pickedProvider !== undefined}
            <p class="kit-stepup__hint">{ui.t('kit.stepup.provider_hint', { provider: providerLabel(pickedProvider) })}</p>
          {/if}
        {/if}
      {/if}
    </form>
    <Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={statusText} />
  </div>
  {#snippet footer()}
    <Button aria-disabled={pending || leaving} onclick={() => !pending && !leaving && (open = false)}>{ui.t('kit.confirm.cancel')}</Button>
    {#if method !== 'deviceKeyApproval'}<Button type="submit" form="{id}-form" tone="primary" aria-disabled={pending || leaving || phase === 'loading' || methods.length === 0}>{pickedProvider !== undefined ? ui.t('kit.auth.provider_button', { provider: providerLabel(pickedProvider) }) : ui.t('kit.auth.verify')}</Button>{/if}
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
