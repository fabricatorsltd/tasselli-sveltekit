<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { getUiContext, kitErrorMessage } from './context.js';
  import { ceremonyErrorMessage, errorCode, isExpiredFlow, sessionEndMessage, traceOf, type CeremonyAnswer, type CeremonyAuthState } from './ceremony.js';
  import { getPasskey, isPasskeyFailure, passkeyFailureKey, supportsPasskeyAutofill, supportsPasskeys } from './passkeys.js';
  import ApprovalPanel from './ApprovalPanel.svelte';
  import Button from './Button.svelte';
  import Choice from './Choice.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import LinkButton from './LinkButton.svelte';
  import type { AuthFlowActivity, AuthFlowMode, AuthFlowProps } from './props.js';

  // Sign in with a password, a passkey, an email link or a provider; the second factor of a login that asks for one;
  // the password reset. Every step is a BFF operation (`/ceremonies`); the BFF keeps the continuation and the challenge,
  // this component keeps what the person typed and the screen they are on.
  let {
    client,
    mode = $bindable('login'),
    initialState,
    token = $bindable(''),
    providers = [],
    providerLabel = (provider: string) => provider,
    providerPath = (provider: string) => `/oidc/${provider}/begin`,
    loginIdentifier = 'username-or-email',
    passkeys = true,
    passkeyByLogin = false,
    passkeyAutofill = false,
    emailLink = true,
    passwordReset = true,
    headingLevel = 1,
    rememberDays,
    navigate = (url: string) => window.location.assign(url),
    onSignedIn,
    onAccountNotLinked,
    onBusyChange,
    header,
    providerRow,
    passwordSuffix,
    footer,
    class: className,
  }: AuthFlowProps = $props();

  // A signed-in state the access policy refused: the session is good, and trying to sign in again would not help.
  const refusedAccess = ['Authentication.AccessDenied', 'Authentication.AccessPolicyUnavailable'];

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);

  let read = $state<CeremonyAuthState>();
  const current = $derived(read ?? initialState);
  // Until then the browser would submit the forms itself: the submit buttons are disabled, which stops the Enter key too,
  // and the forms are POST, so that what the person typed never reaches the address.
  let mounted = $state(false);
  let passkeysOk = $state(false);
  // The browser offers passkeys in autofill, and the state read is over: the passkey request of the login field may start.
  let autofillReady = $state(false);
  // Counts the returns from the back/forward cache, which can end a waiting passkey request without a word.
  let restored = $state(0);
  let pending = $state(false);
  let failure = $state<{ error: unknown } | undefined>();
  let status = $state('');
  let missing = $state<Record<string, boolean>>({});
  // The fields whose values the failed request sent: they point at the failure line.
  let blamed = $state<readonly string[]>([]);
  let login = $state('');
  let password = $state('');
  let code = $state('');
  let newPassword = $state('');
  // Which password fields show their value as text: only a product's `passwordSuffix` turns one on.
  let visible = $state<Record<string, boolean>>({});
  let picked = $state('');
  // The person ticked "remember this device" on the second-factor screen.
  let remember = $state(false);
  let expired = $state(false);
  // Why the last session ended (a refused refresh), from the first state that said so: the read after it no longer does,
  // since the credentials are gone. Shown until the person acts.
  let ended = $state(sessionEndMessage(ui, untrack(() => initialState)));
  let sent = $state(false);
  // A reset the backend refused to write (409 PasswordWriteRefused): the link is spent, the form does not come back.
  let spent = $state(false);
  let rule = $state<{ min: number; max: number } | undefined>();
  let heading = $state<HTMLElement>();
  let root = $state<HTMLElement>();
  let firstScreen = true;
  let finishing = false;
  let leaving = $state(false);
  // What `onBusyChange` was last told, and whether the component is gone: nothing is reported after that.
  let reported: AuthFlowActivity | undefined;
  let gone = false;

  const secondFactor = $derived(current?.status === 'second-factor-required' ? current : undefined);
  const screen = $derived<AuthFlowMode | 'second-factor'>(secondFactor ? 'second-factor' : mode);
  // The approval in the app comes after an authenticator and a passkey, whatever the host's order, and before a recovery
  // code: showing it asks for a code, which counts as an attempt of this login.
  const methods = $derived.by(() => {
    const usable = (secondFactor?.methods ?? []).filter((method) => method === 'totp' || method === 'recovery' || (method === 'passkey' && passkeysOk));
    if (!secondFactor?.methods.includes('deviceKeyApproval')) return usable;
    return [...usable.filter((method) => method !== 'recovery'), 'deviceKeyApproval', ...usable.filter((method) => method === 'recovery')];
  });
  const factor = $derived(methods.includes(picked) ? picked : (methods[0] ?? ''));
  // The host offers to remember the device after a TOTP or a passkey (never a recovery code), and says where it counts.
  const rememberScope = $derived(secondFactor?.rememberFactorOffered === true ? secondFactor.rememberFactorScope : undefined);
  const rememberLabel = $derived.by(() => {
    if (!rememberScope) return '';
    const days = rememberDays !== undefined && Number.isInteger(rememberDays) && rememberDays >= 2 ? rememberDays : undefined;
    if (rememberScope === 'anyNetwork') return days ? ui.t('kit.auth.remember_any_days', { days }) : ui.t('kit.auth.remember_any');
    return days ? ui.t('kit.auth.remember_zone_days', { days }) : ui.t('kit.auth.remember_zone');
  });
  const signedIn = $derived(current?.status === 'authenticated');
  const locked = $derived(pending || leaving || current?.status === 'unavailable');
  const titles = $derived<Record<AuthFlowMode | 'second-factor', string>>({
    login: ui.t('kit.auth.title_login'),
    'second-factor': ui.t('kit.auth.title_second_factor'),
    'email-link': ui.t('kit.auth.title_email_link'),
    'email-link-complete': ui.t('kit.auth.title_email_link_complete'),
    'reset-request': ui.t('kit.auth.title_reset_request'),
    'reset-complete': ui.t('kit.auth.title_reset_complete'),
    'oidc-return': ui.t('kit.auth.title_oidc_return'),
  });
  const autofilling = $derived(passkeyAutofill && passkeys && autofillReady && api !== undefined && screen === 'login' && !signedIn && !locked);
  const title = $derived(titles[screen]);
  const emailOnly = $derived(loginIdentifier === 'email');
  const loginLabel = $derived(ui.t(emailOnly ? 'kit.auth.login_email' : 'kit.auth.login'));
  // A product that words `reset_text` itself keeps its words where only an email signs in, too.
  const resetText = $derived(emailOnly ? (ui.lookup('kit.auth.reset_text_email') ?? ui.lookup('kit.auth.reset_text') ?? ui.t('kit.auth.reset_text_email')) : ui.t('kit.auth.reset_text'));
  const labels = $derived<Record<string, string>>({ totp: ui.t('kit.auth.method_totp'), passkey: ui.t('kit.auth.method_passkey'), recovery: ui.t('kit.auth.method_recovery'), deviceKeyApproval: ui.t('kit.auth.method_approval') });
  const errorText = $derived.by(() => {
    if (spent) return ui.t('kit.auth.reset_refused');
    if (failure) return isPasskeyFailure(failure.error) ? ui.t(passkeyFailureKey(failure.error)) : ceremonyErrorMessage(ui, failure.error);
    if (expired) return ui.t('kit.auth.expired');
    if (ended) return ended;
    if (current?.status === 'unavailable') return refusedAccess.includes(current.error.code) ? ceremonyErrorMessage(ui, current.error) : ui.t('kit.auth.unavailable');
    if (current?.flowError) {
      // A provider login refused because the one factor lives in another client's app (Tasselli 0.35) says so.
      const flow = current.flowErrorReason ? { code: current.flowError, params: { reason: current.flowErrorReason } } : { code: current.flowError };
      return ui.known(flow) ?? (current.flowErrorReason ? kitErrorMessage(ui.t, flow) : undefined) ?? ui.t('kit.auth.provider_failed');
    }
    return '';
  });
  const context = $derived({ screen, title, busy: pending });
  const clock = $derived(mounted && secondFactor ? new Intl.DateTimeFormat(document.documentElement.lang || undefined, { timeStyle: 'short' }).format(secondFactor.expiresAt) : '');

  onMount(() => {
    mounted = true;
    passkeysOk = passkeys && supportsPasskeys();
    void (async () => {
      // The server's state may be older than the page: read the current one, quietly (a failure keeps what was given).
      try {
        read = (await api?.state()) ?? read;
        ended ??= sessionEndMessage(ui, read);
      } catch {
        // The login still works; the failure of a step will say what is wrong.
      }
      if (mode === 'oidc-return') await finishProvider();
      autofillReady = await supportsPasskeyAutofill();
    })();
    return () => {
      report(undefined);
      gone = true;
    };
  });

  // Called here and not from an effect, which would batch a quick start and end into nothing.
  function report(next: AuthFlowActivity | undefined) {
    if (gone || next === reported) return;
    // Before the call: what the product does in it may take the component away.
    reported = next;
    try {
      onBusyChange?.(next);
    } catch {
      // The product's failure; the flow goes on.
    }
  }

  // The form goes away with the lapse: focus that was in it moves to the heading, instead of falling to the page.
  function lapse() {
    const held = root?.ownerDocument.activeElement;
    const inside = held != null && root?.contains(held) === true;
    expired = true;
    if (inside) void tick().then(() => !held.isConnected && heading?.focus());
  }

  // A pending second factor lapses: the person starts again rather than types into a screen the BFF has dropped.
  $effect(() => {
    const at = secondFactor?.expiresAt;
    expired = false;
    if (at === undefined) return;
    const wait = at - Date.now();
    if (wait <= 0) {
      untrack(lapse);
      return;
    }
    const timer = setTimeout(lapse, Math.min(wait, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  });

  // A new screen takes focus on its heading, except the first one: a page does not take focus on load.
  $effect(() => {
    void screen;
    if (firstScreen) {
      firstScreen = false;
      return;
    }
    void tick().then(() => heading?.focus());
  });

  // A screen of its own or one the product binds through `mode`: no password field keeps a revealed value, and no secret
  // that was typed waits for its screen to come back. What a page held before it ran stays on the first screen.
  let shownScreen = untrack(() => screen);
  $effect(() => {
    const next = screen;
    visible = {};
    if (next === shownScreen) return;
    shownScreen = next;
    password = code = newPassword = '';
  });

  // The tick to remember the device is for one second step: it goes when that step starts or ends, however it ends.
  const step = $derived(secondFactor && (secondFactor.flow ?? true));
  $effect(() => {
    void step;
    remember = false;
  });

  // The reset form states the password rule when the BFF reads it; without it the form still works, and the server decides.
  $effect(() => {
    if (screen !== 'reset-complete' || !api || rule) return;
    void api
      .get<{ value?: { minimumLength?: unknown; maximumLength?: unknown } }>(`${ui.apiBase}/password-policy`)
      .then((answer) => {
        const { minimumLength, maximumLength } = answer?.value ?? {};
        if (typeof minimumLength === 'number' && typeof maximumLength === 'number') rule = { min: minimumLength, max: maximumLength };
      })
      .catch(() => {});
  });

  function go(next: AuthFlowMode) {
    mode = next;
    failure = undefined;
    ended = undefined;
    blamed = [];
    status = '';
    missing = {};
    sent = false;
    spent = false;
    code = '';
    password = '';
    newPassword = '';
  }

  async function refresh() {
    try {
      read = await api!.state();
    } catch {
      // The failure that brought us here is already shown.
    }
  }

  function applied(answer: CeremonyAnswer) {
    if (answer.state) read = answer.state;
    if (answer.state?.status === 'authenticated') onSignedIn?.(answer.state);
  }

  // The passkeys in the login field's autofill: one waiting request, ended by any step the person takes (it locks the
  // screen) and started again when the step fails.
  let autofill: AbortController | undefined;
  $effect(() => {
    void restored;
    if (!autofilling) return;
    const controller = new AbortController();
    autofill = controller;
    untrack(() => void offerPasskeys(controller.signal));
    return () => controller.abort();
  });

  // The button and the autofill send the same begin, so the client gives them one request id: after one of them got no
  // answer, the BFF answers the next `Bff.OutcomeUnknown` once. A begin is safe to repeat, with the new id that brings.
  async function beginPasskey(path: string, body: unknown, signal?: AbortSignal) {
    const send = async () => (await api!.operation<{ publicKey: unknown; expiresAt?: string }>(path, body, { signal })).value;
    try {
      return await send();
    } catch (error) {
      if (errorCode(error) !== 'Bff.OutcomeUnknown') throw error;
      return await send();
    }
  }

  // A failure is silent and ends the offer: nothing was asked of the person, and the passkey button still works.
  async function offerPasskeys(signal: AbortSignal) {
    try {
      while (!signal.aborted) {
        // The browser holds one challenge for all its tabs: a tab in the background does not take it.
        await shown(signal);
        if (signal.aborted) return;
        const value = await beginPasskey('/login/passkey', {}, signal);
        const credential = await pickedPasskey(value, signal);
        if (signal.aborted) return;
        if (credential) return await run('passkey', async () => applied(await api!.operation('/login/passkey/complete', { credential })));
      }
    } catch {
      // Aborted, or not available.
    }
  }

  // The passkey the person picks, or undefined once the challenge is about to expire.
  async function pickedPasskey(begun: { publicKey: unknown; expiresAt?: string } | undefined, signal: AbortSignal) {
    const left = Date.parse(begun?.expiresAt ?? '') - Date.now() - 5_000;
    const renew = new AbortController();
    // At least half a minute, so a wrong device clock cannot turn the renewal into a stream of requests.
    const timer = Number.isNaN(left) ? undefined : setTimeout(() => renew.abort(), Math.min(Math.max(left, 30_000), 600_000));
    const stop = () => renew.abort();
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    try {
      return await getPasskey(begun?.publicKey, { conditional: true, signal: renew.signal });
    } catch (error) {
      if (!renew.signal.aborted) throw error;
      return undefined;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
    }
  }

  // Waits until the page is visible: a tab left in the background does not keep renewing its challenge.
  function shown(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (document.visibilityState !== 'visible' && !signal.aborted) return;
        document.removeEventListener('visibilitychange', check);
        signal.removeEventListener('abort', check);
        resolve();
      };
      document.addEventListener('visibilitychange', check);
      signal.addEventListener('abort', check);
      check();
    });
  }

  async function run(activity: AuthFlowActivity, work: () => Promise<void>, { checkFlow = false, fields = [] as readonly string[] } = {}) {
    if (pending || !api) return;
    pending = true;
    report(activity);
    // Now, not when the effect notices: the browser refuses a second passkey request while one waits.
    autofill?.abort();
    failure = undefined;
    ended = undefined;
    blamed = [];
    status = '';
    try {
      await work();
    } catch (error) {
      failure = { error };
      blamed = fields;
      if (errorCode(error) === 'Authentication.AccountNotLinked') onAccountNotLinked?.((error as { params?: Readonly<Record<string, string | number>> }).params);
      if (checkFlow || isExpiredFlow(error)) await refresh();
    } finally {
      pending = false;
      // While the page leaves for a provider the controls stay locked, and it stays what is running.
      if (!leaving) report(undefined);
    }
  }

  // An empty required field is the person's to fill in: it is marked beside the field and nothing is sent.
  // Where only an email signs in, a username would be answered as if a message were on its way.
  const notEmail = (value: string) => emailOnly && !value.includes('@');
  function complete(...fields: Array<[string, string]>): boolean {
    missing = Object.fromEntries(fields.filter(([name, value]) => value.trim() === '' || (name === 'login' && notEmail(value))).map(([name]) => [name, true]));
    return Object.keys(missing).length === 0;
  }
  const required = (name: string) => {
    if (!missing[name]) return undefined;
    return ui.t(name === 'login' && login.trim() !== '' ? 'kit.auth.login_not_email' : 'kit.error.required');
  };
  const cause = (name: string) => (failure && blamed.includes(name) ? `${id}-error` : undefined);
  // A field the person edits loses its own mark and its link to the failure line; the failure line stays.
  function edited(name: string) {
    if (missing[name]) delete missing[name];
    if (blamed.includes(name)) blamed = blamed.filter((field) => field !== name);
  }
  const reveal = (name: string) => ({ name, visible: visible[name] === true, toggle: () => (visible[name] = !visible[name]), setVisible: (value: boolean) => (visible[name] = value) });
  const passwordType = (name: string) => (passwordSuffix && visible[name] ? 'text' : 'password');

  async function signIn(event: SubmitEvent) {
    event.preventDefault();
    if (locked || !complete(['login', login], ['password', password])) return;
    // The password is hidden while the answer is awaited, and a password manager sees a password field.
    visible.password = false;
    await run(
      'password',
      async () => {
        try {
          applied(await api!.operation('/login/password', { login, password }));
        } finally {
          password = '';
          visible.password = false;
        }
      },
      { fields: ['login', 'password'] },
    );
  }

  // A discoverable passkey, or with `passkeyByLogin` and a login typed, one of the passkeys the BFF lists for it.
  async function passkeyLogin() {
    if (locked) return;
    const named = passkeyByLogin ? login.trim() : '';
    if (named && !complete(['login', login])) return;
    const path = named ? '/login/passkey/identifier' : '/login/passkey';
    await run(
      'passkey',
      async () => {
        const value = await beginPasskey(path, named ? { login: named } : {});
        const credential = await getPasskey(value?.publicKey);
        applied(await api!.operation(`${path}/complete`, { credential }));
      },
      { fields: named ? ['login'] : [] },
    );
  }

  async function secondStep(event: SubmitEvent) {
    event.preventDefault();
    if (locked || expired || !factor || factor === 'deviceKeyApproval') return;
    if (factor === 'passkey') return passkeySecond();
    if (!complete(['code', code])) return;
    const path = factor === 'recovery' ? '/login/second-factor/recovery' : '/login/second-factor/totp';
    await run(
      factor === 'recovery' ? 'recovery' : 'totp',
      async () => {
        try {
          applied(await api!.operation(path, factor === 'totp' && remember && rememberScope ? { code, rememberFactor: true } : { code }));
        } finally {
          code = '';
        }
      },
      { checkFlow: true, fields: ['code'] },
    );
  }

  async function passkeySecond() {
    await run(
      'passkey',
      async () => {
        const { value } = await api!.operation<{ publicKey: unknown }>('/login/second-factor/passkey');
        const credential = await getPasskey(value?.publicKey);
        applied(await api!.operation('/login/second-factor/passkey/complete', remember && rememberScope ? { credential, rememberFactor: true } : { credential }));
      },
      { checkFlow: true },
    );
  }

  // The approval polls by itself, outside `run`: the screen stays usable while it waits.
  function approved(answer: CeremonyAnswer) {
    failure = undefined;
    applied(answer);
  }

  async function approvalFailed(error: unknown) {
    failure = { error };
    blamed = [];
    await refresh();
    // The sign-in went through elsewhere (another tab, or an answer that never arrived): the page follows it.
    if (read?.status === 'authenticated') approved({ state: read });
  }

  async function startOver() {
    await run('cancel', async () => {
      const shown = current;
      if (shown?.status === 'anonymous' || shown?.status === 'second-factor-required') {
        const answer = shown.flow ? await api!.operation('/cancel', { flow: shown.flow }) : undefined;
        // An approval that arrived while the person cancelled signed them in before the cancel ran.
        if (current?.status === 'authenticated') return;
        if (answer?.state) applied(answer);
        else read = { status: 'anonymous', csrf: shown.csrf };
      }
      expired = false;
      remember = false;
      go('login');
    });
  }

  async function requestLink(event: SubmitEvent) {
    event.preventDefault();
    if (locked || !complete(['login', login])) return;
    await run(
      'email-link',
      async () => {
        await api!.operation('/login/email-link', { login });
        sent = true;
        status = ui.t('kit.auth.link_sent');
      },
      { fields: ['login'] },
    );
  }

  async function completeLink(event: SubmitEvent) {
    event.preventDefault();
    if (locked || !complete(['token', token])) return;
    await run(
      'email-link',
      async () => {
        try {
          applied(await api!.operation('/login/email-link/complete', { token: token.trim() }));
        } finally {
          token = '';
        }
      },
      { fields: ['token'] },
    );
  }

  async function requestReset(event: SubmitEvent) {
    event.preventDefault();
    if (locked || !complete(['login', login])) return;
    await run(
      'password-reset',
      async () => {
        await api!.operation('/password-reset/request', { login });
        sent = true;
        status = ui.t('kit.auth.reset_sent');
      },
      { fields: ['login'] },
    );
  }

  async function completeReset(event: SubmitEvent) {
    event.preventDefault();
    if (locked || !complete(['token', token], ['newPassword', newPassword])) return;
    visible.newPassword = false;
    await run(
      'password-reset',
      async () => {
        try {
          await api!.operation('/password-reset/complete', { token: token.trim(), newPassword });
          token = '';
          sent = true;
          status = ui.t('kit.auth.reset_done');
        } catch (error) {
          if (errorCode(error) === 'Authentication.PasswordWriteRefused') {
            token = '';
            spent = true;
          }
          throw error;
        } finally {
          newPassword = '';
          visible.newPassword = false;
        }
      },
      { fields: ['token', 'newPassword'] },
    );
  }

  // A path that stays on this origin once the browser resolves it: `//host` and `/\host` (a backslash reads as a slash)
  // leave it, so a backslash is refused outright and the resolved origin must match.
  function sameSitePath(target: unknown): target is string {
    if (typeof target !== 'string' || !target.startsWith('/') || target.includes('\\')) return false;
    try {
      return new URL(target, location.origin).origin === location.origin;
    } catch {
      return false;
    }
  }

  async function startProvider(provider: string) {
    if (locked) return;
    await run('provider', async () => {
      const { value } = await api!.operation<{ navigate?: unknown }>(providerPath(provider));
      const target = value?.navigate;
      // The BFF answers a path of this site (its navigate route); anything else is not followed.
      if (!sameSitePath(target)) throw new TypeError('The provider address is not a path of this site.');
      // The page is about to leave: the controls stay locked, so the person cannot start it twice. A typed password goes
      // now, so the page the browser may bring back with "back" holds none.
      password = '';
      visible.password = false;
      leaving = true;
      try {
        navigate(target);
      } catch (error) {
        // The page stays: the controls unlock and the failure is shown.
        leaving = false;
        throw error;
      }
    });
  }

  async function finishProvider() {
    if (finishing || !api || current?.flowError || signedIn) return;
    finishing = true;
    await run('provider', async () => {
      applied(await api!.operation('/login/oidc/complete'));
    });
    finishing = false;
  }

  const Heading = $derived(`h${headingLevel}` as 'h1');
</script>

{#snippet passwordReveal()}{@render passwordSuffix?.(reveal('password'))}{/snippet}
{#snippet newPasswordReveal()}{@render passwordSuffix?.(reveal('newPassword'))}{/snippet}

<!-- A page restored from the back/forward cache comes back with its controls locked: the leave did not happen. -->
<svelte:window onpageshow={(event) => event.persisted && ((leaving = false), (restored += 1), !pending && report(undefined))} />

<div bind:this={root} class={['kit-auth', className]} aria-busy={pending}>
  {#if header}{@render header(context)}{/if}
  <svelte:element this={Heading} bind:this={heading} tabindex="-1" class="kit-auth__title">{title}</svelte:element>

  {#if signedIn}
    <!-- The status line below says it. -->
  {:else if screen === 'second-factor'}
    {#if expired}
      <Button tone="primary" onclick={startOver}>{ui.t('kit.auth.start_over')}</Button>
    {:else if methods.length === 0}
      <p class="kit-auth__text">{ui.t('kit.auth.no_second_factor')}</p>
      <LinkButton aria-disabled={pending} onclick={() => !pending && startOver()}>{ui.t('kit.auth.cancel')}</LinkButton>
    {:else}
      <form class="kit-auth__form" method="POST" onsubmit={secondStep}>
        {#if methods.length > 1}
          <Choice legend={ui.t('kit.auth.second_factor_legend')} options={methods.map((value) => ({ value, label: labels[value] ?? value }))} value={factor} onchange={(value) => ((picked = value), (code = ''), (missing = {}))} locked={pending} />
        {/if}
        {#if factor === 'passkey'}
          <p class="kit-auth__text">{ui.t('kit.stepup.passkey_hint')}</p>
        {:else if factor === 'deviceKeyApproval'}
          {#if mounted && api}<ApprovalPanel client={api} operation="signIn" {locked} moved={picked !== ''} onrenew={() => (failure = undefined)} onapproved={approved} onfailed={approvalFailed} />{/if}
        {:else}
          <Field
            label={factor === 'recovery' ? ui.t('kit.auth.code_recovery') : ui.t('kit.auth.code_totp')}
            name="{id}-code"
            bind:value={code}
            autocomplete="one-time-code"
            inputmode={factor === 'totp' ? 'numeric' : 'text'}
            maxlength={128}
            error={required('code')}
            aria-describedby={cause('code')}
            oninput={() => edited('code')}
          />
        {/if}
        {#if rememberScope && factor !== 'recovery' && factor !== 'deviceKeyApproval'}
          <label class="kit-auth__remember">
            <input type="checkbox" checked={remember} aria-disabled={locked || undefined} onchange={(event) => (locked ? (event.currentTarget.checked = remember) : (remember = event.currentTarget.checked))} />
            <span>{rememberLabel}</span>
          </label>
        {/if}
        {#if factor !== 'deviceKeyApproval'}
          <Button type="submit" disabled={!mounted} tone="primary" aria-disabled={locked}>{factor === 'passkey' ? ui.t('kit.auth.use_passkey') : ui.t('kit.auth.verify')}</Button>
          {#if clock}<p class="kit-auth__note">{ui.t('kit.auth.valid_until', { time: clock })}</p>{/if}
        {/if}
        <LinkButton aria-disabled={pending} onclick={() => !pending && startOver()}>{ui.t('kit.auth.cancel')}</LinkButton>
      </form>
    {/if}
  {:else if screen === 'login'}
    <form class="kit-auth__form" method="POST" onsubmit={signIn}>
      <Field label={loginLabel} inputmode={emailOnly ? 'email' : undefined} name="{id}-login" bind:value={login} autocomplete={passkeyAutofill ? 'username webauthn' : 'username'} maxlength={254} error={required('login')} aria-describedby={cause('login')} oninput={() => edited('login')} />
      <Field label={ui.t('kit.auth.password')} name="{id}-password" type={passwordType('password')} bind:value={password} autocomplete="current-password" error={required('password')} aria-describedby={cause('password')} oninput={() => edited('password')} suffix={passwordSuffix ? passwordReveal : undefined} />
      <Button type="submit" disabled={!mounted} tone="primary" aria-disabled={locked}>{ui.t('kit.auth.submit_login')}</Button>
    </form>
    {#if (passkeys && passkeysOk) || providers.length > 0}
      <div class="kit-auth__group" role="group" aria-label={ui.t('kit.auth.other_ways')}>
        {#if passkeys && passkeysOk}<Button aria-disabled={locked} onclick={passkeyLogin}>{ui.t('kit.auth.passkey_login')}</Button>{/if}
        {#each providers as provider (provider)}
          {#if providerRow}
            {@render providerRow({ provider, label: providerLabel(provider), start: () => startProvider(provider), disabled: locked })}
          {:else}
            <Button aria-disabled={locked} onclick={() => startProvider(provider)}>{ui.t('kit.auth.provider_button', { provider: providerLabel(provider) })}</Button>
          {/if}
        {/each}
      </div>
    {/if}
    {#if passwordReset || emailLink}
      <div class="kit-auth__links">
        {#if passwordReset}<LinkButton aria-disabled={pending} onclick={() => !pending && go('reset-request')}>{ui.t('kit.auth.forgot_password')}</LinkButton>{/if}
        {#if emailLink}<LinkButton aria-disabled={pending} onclick={() => !pending && go('email-link')}>{ui.t('kit.auth.email_link_option')}</LinkButton>{/if}
      </div>
    {/if}
  {:else if screen === 'email-link'}
    <form class="kit-auth__form" method="POST" onsubmit={requestLink}>
      <p class="kit-auth__text">{ui.t('kit.auth.email_link_text')}</p>
      <Field label={loginLabel} inputmode={emailOnly ? 'email' : undefined} name="{id}-login" bind:value={login} autocomplete="username" maxlength={254} error={required('login')} aria-describedby={cause('login')} oninput={() => edited('login')} />
      <Button type="submit" disabled={!mounted} tone="primary" aria-disabled={locked}>{ui.t('kit.auth.send_link')}</Button>
    </form>
    <div class="kit-auth__links">
      {#if sent}<LinkButton onclick={() => go('email-link-complete')}>{ui.t('kit.auth.have_code')}</LinkButton>{/if}
      <LinkButton aria-disabled={pending} onclick={() => !pending && go('login')}>{ui.t('kit.auth.back_to_login')}</LinkButton>
    </div>
  {:else if screen === 'email-link-complete'}
    <form class="kit-auth__form" method="POST" onsubmit={completeLink}>
      <Field label={ui.t('kit.auth.link_code')} name="{id}-token" bind:value={token} autocomplete="one-time-code" maxlength={4096} error={required('token')} aria-describedby={cause('token')} oninput={() => edited('token')} />
      <Button type="submit" disabled={!mounted} tone="primary" aria-disabled={locked}>{ui.t('kit.auth.complete_link')}</Button>
    </form>
    <div class="kit-auth__links">
      <LinkButton aria-disabled={pending} onclick={() => !pending && go('email-link')}>{ui.t('kit.auth.request_new_link')}</LinkButton>
      <LinkButton aria-disabled={pending} onclick={() => !pending && go('login')}>{ui.t('kit.auth.back_to_login')}</LinkButton>
    </div>
  {:else if screen === 'reset-request'}
    <form class="kit-auth__form" method="POST" onsubmit={requestReset}>
      <p class="kit-auth__text">{resetText}</p>
      <Field label={loginLabel} inputmode={emailOnly ? 'email' : undefined} name="{id}-login" bind:value={login} autocomplete="username" maxlength={254} error={required('login')} aria-describedby={cause('login')} oninput={() => edited('login')} />
      <Button type="submit" disabled={!mounted} tone="primary" aria-disabled={locked}>{ui.t('kit.auth.send_reset')}</Button>
    </form>
    <div class="kit-auth__links">
      {#if sent}<LinkButton onclick={() => go('reset-complete')}>{ui.t('kit.auth.have_code')}</LinkButton>{/if}
      <LinkButton aria-disabled={pending} onclick={() => !pending && go('login')}>{ui.t('kit.auth.back_to_login')}</LinkButton>
    </div>
  {:else if screen === 'reset-complete'}
    {#if sent}
      <LinkButton onclick={() => go('login')}>{ui.t('kit.auth.back_to_login')}</LinkButton>
    {:else if spent}
      <div class="kit-auth__links">
        <LinkButton aria-disabled={pending} onclick={() => !pending && go('reset-request')}>{ui.t('kit.auth.request_new_instructions')}</LinkButton>
        <LinkButton aria-disabled={pending} onclick={() => !pending && go('login')}>{ui.t('kit.auth.back_to_login')}</LinkButton>
      </div>
    {:else}
      <form class="kit-auth__form" method="POST" onsubmit={completeReset}>
        <Field label={ui.t('kit.auth.link_code')} name="{id}-token" bind:value={token} autocomplete="one-time-code" maxlength={4096} error={required('token')} aria-describedby={cause('token')} oninput={() => edited('token')} />
        <Field
          label={ui.t('kit.auth.new_password')}
          name="{id}-new-password"
          type={passwordType('newPassword')}
          bind:value={newPassword}
          autocomplete="new-password"
          maxlength={rule?.max}
          hint={rule ? ui.t('kit.auth.password_rule', { min: rule.min, max: rule.max }) : undefined}
          error={required('newPassword')}
          aria-describedby={cause('newPassword')}
          oninput={() => edited('newPassword')}
          suffix={passwordSuffix ? newPasswordReveal : undefined}
        />
        <Button type="submit" disabled={!mounted} tone="primary" aria-disabled={locked}>{ui.t('kit.auth.complete_reset')}</Button>
      </form>
      <div class="kit-auth__links">
        <LinkButton aria-disabled={pending} onclick={() => !pending && go('reset-request')}>{ui.t('kit.auth.request_new_instructions')}</LinkButton>
        <LinkButton aria-disabled={pending} onclick={() => !pending && go('login')}>{ui.t('kit.auth.back_to_login')}</LinkButton>
      </div>
    {/if}
  {:else if screen === 'oidc-return'}
    {#if failure || current?.flowError}
      <div class="kit-auth__links">
        {#if !current?.flowError}<Button tone="primary" aria-disabled={locked} onclick={finishProvider}>{ui.t('kit.auth.retry')}</Button>{/if}
        <Button tone={current?.flowError ? 'primary' : 'neutral'} aria-disabled={pending} onclick={startOver}>{ui.t('kit.auth.back_to_login')}</Button>
      </div>
    {:else}
      <p class="kit-auth__text">{ui.t('kit.auth.finishing')}</p>
    {/if}
  {/if}

  <Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={signedIn ? ui.t('kit.auth.signed_in') : status || (pending ? ui.t('kit.confirm.working') : '')} />
  {#if footer}{@render footer(context)}{/if}
</div>

<style>
  .kit-auth {
    box-sizing: border-box;
    width: min(var(--kit-dialog-width), 100%);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-auth__title {
    margin: 0 0 var(--kit-space-4);
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-auth__title:focus {
    outline: none;
  }
  .kit-auth__form {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-auth__form > :global(.kit-field) {
    align-self: stretch;
  }
  .kit-auth__group {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-2);
    margin-block-start: var(--kit-space-4);
  }
  .kit-auth__links {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2) var(--kit-space-4);
    margin-block-start: var(--kit-space-4);
  }
  .kit-auth__remember {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
  }
  .kit-auth__text,
  .kit-auth__note {
    margin: 0;
  }
  .kit-auth__note {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
</style>
