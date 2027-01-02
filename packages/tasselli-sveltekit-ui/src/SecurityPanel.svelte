<script lang="ts">
  import './theme.css';
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { getUiContext, type StepUpHandler } from './context.js';
  import { ceremonyErrorMessage, errorCode, isOutcomeUnknown, reauthenticationRefusal, traceOf, type CeremonyAnswer, type CeremonyAuthState } from './ceremony.js';
  import { isStepUpRequired, runAction } from './confirm.js';
  import { isolate } from '@tasselli/ui-core/isolate';
  import { createPasskey, createPasskeyEnrollment, isPasskeyFailure, passkeyFailureKey, supportsPasskeys } from './passkeys.js';
  import { drawnQr } from '@tasselli/ui-core/qr';
  import { accountChangeRequest, completeProviderVerification, hasProviderReturn, holdsFreshProof, holdsSecondFactor, stepUpProviders, takeProviderReturn, type ProviderReturn } from './stepup.js';
  import Button from './Button.svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import CopyValue from './CopyValue.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import LinkButton from './LinkButton.svelte';
  import type { SecurityFactor, SecurityPanelProps, SecuritySession } from './props.js';

  // The person's sign-in methods: what they have (from the authentication state), the list of factors, adding an
  // authenticator app or a passkey, removing a factor, replacing the recovery codes, and ending sessions. The BFF table
  // decides which writes need a step-up (by default removal and codes; an enrollment at its begin; not the sessions).
  // When the BFF refuses one with 409 `Bff.StepUpRequired`, the provider's step-up handler (a mounted `StepUpDialog`)
  // verifies the person and the write runs again once. Secrets the BFF delivers once (the authenticator key, the
  // recovery codes) live in this component only until the person is done with them.
  let { client, initialState, qr, onSignedOut, onChanged, sessions = true, recoveryCodes = true, primaryProof = false, recoveryReplacement, reauthenticationProviders = [], renameFactors = false, canRemoveFactor, formatInstant, headingLevel = 2, recoveryCodesFilename, appName, account, empty, factorRow, actions, extra, class: className }: SecurityPanelProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const api = $derived(client ?? ui.client);
  const render = $derived(qr ?? ui.qr);
  const formatter = $derived(formatInstant ?? ui.formatInstant);

  let read = $state<CeremonyAuthState>();
  const current = $derived(read ?? initialState);
  const identity = $derived(current?.status === 'authenticated' ? current.identity : undefined);

  let factors = $state<SecurityFactor[] | null | undefined>();
  // The live sessions: undefined while loading, `failed` to offer a retry, null where none is offered (a host without
  // the list, a restricted session, an impersonation), which leaves only the two sign-out buttons.
  let live = $state<SecuritySession[] | null | 'failed' | undefined>();
  let passkeysOk = $state(false);
  let pending = $state(false);
  // `lost`: the answer to a replacement did not arrive, and the methods read after it say that the old app is still there
  // (`kept`) or nothing (`unknown`): the new app may be the one that works.
  let failure = $state<{ error: unknown; lost?: 'kept' | 'unknown' } | undefined>();
  // The failure the person edited the code after: the field no longer points at it, the failure line stays.
  let edited = $state<{ error: unknown }>();
  let status = $state('');
  let signInAgain = $state(false);
  let name = $state('');
  let code = $state('');
  let missing = $state(false);
  let enrolment = $state<
    | { kind: 'totp'; phase: 'name' }
    | { kind: 'totp'; phase: 'code'; secret: string; address: string; image?: string | undefined; expiresAt?: number | undefined }
    | { kind: 'passkey'; phase: 'name' }
    | { kind: 'passkey'; phase: 'ready' }
    | undefined
  >();
  // The method being renamed, its new name and whether that was left empty.
  let renaming = $state<{ id: string; name: string; missing: boolean } | undefined>();
  // The authenticator enrollment replaces the one the account has; and it did, in this panel.
  let replacing = $state(false);
  let replaced = $state(false);
  let codes = $state<string[] | undefined>();
  // When the codes arrived, for the header of their file.
  let codesAt = '';
  let listHeading = $state<HTMLElement>();
  let codesHeading = $state<HTMLElement>();
  let sessionsHeading = $state<HTMLElement>();
  let panel = $state<HTMLElement>();

  const Heading = $derived(`h${headingLevel}` as 'h2');
  const SubHeading = $derived(`h${Math.min(headingLevel + 1, 6)}` as 'h3');
  // A factor that lives in another client's app (Tasselli 0.35) leaves nothing to enroll here: the host refuses it.
  const elsewhere = $derived(identity?.mfa.factorElsewhere === true && identity.mfa.setupRequired);
  const allowed = $derived(elsewhere ? [] : (identity?.mfa.allowedFactors ?? []));
  const hasTotp = $derived(identity?.factors.totp === true);
  const canAddTotp = $derived(allowed.includes('totp') && !hasTotp);
  // In a session opened with a recovery code, on a host that allows it: a new authenticator app in place of the lost one.
  const canReplaceTotp = $derived((recoveryReplacement ?? identity?.mfa.recoveryReplacement === true) && identity?.degradedRecovery === true && hasTotp && allowed.includes('totp') && !replaced);
  const canAddPasskey = $derived(allowed.includes('passkey') && passkeysOk);
  const hasSecondFactor = $derived(identity ? holdsSecondFactor(identity) : false);
  // Tasselli 0.36 in FreshFactor mode (RFC 0010): each password or factor change needs a step-up begun for it.
  const change = $derived(identity?.accountChange);
  // A replacement the host refuses for the session is not asked again with a verification: a session raised above the
  // recovery code may not replace the app at all. The way on is another code, or support.
  // The completion goes without the BFF's step-up, so the host's own codes arrive there.
  const replacementRefusals = ['Bff.StepUpRequired', 'Authentication.StepUpRequired', 'Authentication.ReauthenticationRequired', 'Authentication.FactorAlreadyExists'];
  const refusesReplacement = (error: unknown) => replacementRefusals.includes(errorCode(error) ?? '');
  const replacementRefused = $derived(replacing && enrolment?.kind === 'totp' && refusesReplacement(failure?.error));
  const errorText = $derived(failure?.lost ? (ui.known(failure.error) ?? ui.t(failure.lost === 'kept' ? 'kit.security.replace_kept' : 'kit.security.replace_unknown')) : replacementRefused ? (ui.known(failure!.error) ?? ui.t('kit.security.replace_refused')) : failure ? (isPasskeyFailure(failure.error) ? ui.t(passkeyFailureKey(failure.error)) : ceremonyErrorMessage(ui, failure.error)) : '');
  const methodNames = $derived<Record<string, string>>({ totp: ui.t('kit.security.summary_totp'), passkey: ui.t('kit.auth.method_passkey'), recovery: ui.t('kit.security.summary_codes') });
  const busy = $derived(pending || enrolment?.phase === 'ready');

  onMount(() => {
    passkeysOk = supportsPasskeys();
    void reload().then(async () => {
      await resumeEnrolment();
      await loadSessions();
    });
  });

  // Set once the panel is gone: nothing it began sends anything after its own teardown cancel.
  let destroyed = false;

  // What the BFF delivered once does not outlive the panel, nor does an enrollment left half way: its challenge is
  // dropped as Cancel drops it (best effort, scoped to the session and binding that began it).
  onDestroy(() => {
    const dropping = enrolment !== undefined;
    stopWatch();
    enrollment.reset();
    const target = api;
    codes = undefined;
    codesAt = '';
    enrolment = undefined;
    code = '';
    if (dropping) dropServerWork(target);
    destroyed = true;
  });

  // The session and the backend binding an enrollment began under, kept from its start.
  let enrolSession: string | undefined;
  let enrolBinding: string | undefined;

  // Asks the BFF to drop what the enrollment holds there, best effort. The cancel names the session and the binding
  // that began the enrollment, and the BFF drops nothing under any other: the BFF context is shared by the browser's
  // tabs, so a panel that has not yet noticed a sign-out, another sign-in or a new binding never ends the work held
  // there now. Without both nothing is sent, and the challenge lapses at its own expiry. A panel already torn down
  // sends nothing more.
  function dropServerWork(target = api) {
    if (destroyed || enrolSession === undefined || enrolBinding === undefined) return;
    void target?.operation('/cancel', { session: enrolSession, binding: enrolBinding }).catch(() => {});
  }

  // Keeps who the enrollment belongs to, from the state the panel holds before its begin.
  function own(state: CeremonyAuthState | undefined) {
    enrolSession = sessionOf(state);
    enrolBinding = enrolSession === undefined ? undefined : state?.binding;
  }

  async function reload() {
    if (!api) return;
    try {
      read = await api.state();
      // The OIDC outcome comes once: kept for the resume, whichever read carried it.
      refusal = reauthenticationRefusal(read) ?? refusal;
    } catch {
      // The state the page was given stays; the factor list below reports its own failure.
    }
    factors = undefined;
    // Without a person in the state (signed out, or a state the BFF refused) there is no list to read: the BFF would
    // refuse it too.
    if (current?.status !== 'authenticated') {
      factors = null;
      return;
    }
    try {
      const answer = await api.get<{ value?: unknown }>(`${ui.apiBase}/factors`);
      factors = Array.isArray(answer?.value) ? (answer.value as SecurityFactor[]) : null;
    } catch {
      factors = null;
    }
  }

  // Answers after which the list is not offered: a host without the route, and a session that may not list.
  const unlisted = (error: unknown) => {
    const { status, code } = (typeof error === 'object' && error !== null ? error : {}) as { status?: unknown; code?: unknown };
    return status === 404 || status === 405 || code === 'Authentication.SessionRestricted' || code === 'Bff.SessionRestricted' || code === 'Impersonation.ActorRefused';
  };

  async function loadSessions() {
    if (!api || !sessions || destroyed) return;
    if (current?.status !== 'authenticated') {
      live = null;
      return;
    }
    live = undefined;
    try {
      const answer = await api.get<{ value?: { sessions?: unknown } }>(`${ui.apiBase}/sessions`);
      const list = answer?.value?.sessions;
      live = Array.isArray(list) ? (list as SecuritySession[]) : 'failed';
    } catch (error) {
      live = unlisted(error) ? null : 'failed';
    }
  }

  // Runs a write. A step-up refusal goes to the provider's handler and the write runs again once; anything left over
  // is the person's to see. An account change in FreshFactor mode asks the step-up for that purpose.
  async function guarded<T>(work: () => Promise<T>, accountChange = false): Promise<{ value: T; steppedUp: boolean }> {
    let steppedUp = false;
    const handler = ui.stepUp;
    // A verification that ends after the panel is gone does not run the write again.
    const outcome = await runAction(() => (destroyed ? Promise.reject(new DOMException('The panel is gone.', 'AbortError')) : work()), {
      stepUp: handler
        ? (request) => {
            steppedUp = true;
            return handler(accountChange && change ? { ...request, purpose: 'accountChange' } : request);
          }
        : undefined,
    });
    if (outcome.status === 'done') return { value: outcome.value as T, steppedUp };
    throw outcome.error;
  }

  // With `primaryProof`, an enrollment on a Primary session begins under a fresh password proof, which the BFF sends with
  // the begin: Tasselli 0.32 then raises the session to MultiFactor at the completion. From Tasselli 0.33 a provider the
  // product serves proves it too; the browser goes there and back, and `resumeEnrolment` carries on. `closed`: the
  // person closed the dialog and nothing begins. `skipped`: no handler or nothing to prove with, and the enrollment
  // runs as before.
  async function provePrimary(resume: { enrollment: 'totp' | 'passkey'; name: string }): Promise<'skipped' | 'proven' | 'closed'> {
    const handler = ui.stepUp;
    if (!primaryProof || !handler || identity?.session.assurance !== 'primary') return 'skipped';
    // In FreshFactor mode a person with a factor proves the change with it (`proveChange`), not with the first factor.
    if (change && hasSecondFactor) return 'skipped';
    if (!identity.reauthentication.password && stepUpProviders(current, reauthenticationProviders).length === 0) return 'skipped';
    // Only a panel that serves providers names what it resumes: the request stays as before for every other. In
    // FreshFactor mode the proof is begun for the account change, at the first factor's level.
    const resumed = reauthenticationProviders.length ? resume : undefined;
    const answer = await handler({ error: undefined, factor: 'primary', ...(resumed ? { resume: resumed } : {}), ...(change ? { purpose: 'accountChange' as const, accountChange: { level: 'primary' } } : {}) });
    if (destroyed) return 'closed';
    if (answer === true) return 'proven';
    // A handler with no way to prove the first factor answers a request with `resume` undefined, without asking (a
    // StepUpDialog without these providers): the enrollment begins as without a proof, never blocked.
    return answer === undefined && resumed !== undefined ? 'skipped' : 'closed';
  }

  // Before an account change in FreshFactor mode (Tasselli 0.36): the step-up begun for it, at `level`, unless the BFF
  // still holds such a proof (a verification asked by the change's refusal, before the confirm dialog runs it again).
  // `skipped` in Session mode, for a person without a factor (whose session still counts) and without a handler: the
  // change is sent as before, and a refusal asks through `guarded` or the confirm dialog.
  async function proveChange(level = 'multiFactor'): Promise<'skipped' | 'proven' | 'closed'> {
    const request = accountChangeRequest(current, level);
    const handler = ui.stepUp;
    if (!request || !handler) return 'skipped';
    try {
      if (holdsFreshProof(await api!.state(), { purpose: 'accountChange' })) return 'proven';
    } catch {
      // A state that cannot be read: the handler is asked.
    }
    if (destroyed) return 'closed';
    const answer = await handler(request);
    if (destroyed) return 'closed';
    return answer === true ? 'proven' : 'closed';
  }

  // A step-up the person closed before an account change: nothing was sent, and the dialog says a verification is needed
  // without asking again.
  const declined = () => Object.assign(new Error('The person did not verify.'), { code: 'Bff.StepUpRequired', declined: true });
  const changeRefusal = (error: unknown) => isStepUpRequired(error) && (error as { declined?: unknown }).declined !== true;
  // A refusal of a removal or new codes in FreshFactor mode asks the step-up for the change, even when it names no
  // purpose (a held proof the host no longer takes answers a plain refusal). Session mode keeps the provider's handler.
  const changeStepUp = $derived<StepUpHandler | undefined>(
    change
      ? (request) => {
          const handler = ui.stepUp;
          return handler ? handler({ ...request, purpose: 'accountChange' }) : false;
        }
      : undefined,
  );

  // Back from the provider a primary proof went to (Tasselli 0.33): the BFF holds the provider's proof, and the
  // enrollment the person asked for begins under it at once, as after a password. A failure stays on the name step.
  // A provider refusal the state reported once (the server's read in `initialState`, or the panel's first read).
  let refusal = reauthenticationRefusal(untrack(() => initialState));

  async function resumeEnrolment() {
    if (!primaryProof || reauthenticationProviders.length === 0 || destroyed || !identity || !hasProviderReturn('resume')) return;
    const back: ProviderReturn | undefined = takeProviderReturn(identity.session.id, 'resume');
    const kind = back?.resume?.enrollment;
    if (kind !== 'totp' && kind !== 'passkey') return;
    const label = back!.resume!.name || ui.t(kind === 'totp' ? 'kit.security.default_totp_name' : 'kit.security.default_passkey_name');
    name = label;
    own(current);
    enrolment = { kind, phase: 'name' };
    // The provider refused, or the person cancelled there: its code, no completion and nothing begun.
    const refused = refusal;
    refusal = undefined;
    if (refused) {
      failure = { error: refused };
      return;
    }
    if (kind === 'totp') {
      let begun = false;
      const ok = await act(async () => {
        await completeProviderVerification(api!, back!.purpose === 'accountChange' ? 'accountChange' : undefined);
        begun = true;
        await openTotp(label);
      });
      if (ok && begun) void focusAfter(() => panel?.querySelector<HTMLElement>('[data-kit-initial]') ?? undefined);
      return;
    }
    passkeyLabel = label;
    // The page loaded without the person's press: the browser may want one, which the ready step asks for.
    await runPasskey(async () => {
      await completeProviderVerification(api!, back!.purpose === 'accountChange' ? 'accountChange' : undefined);
      return true;
    });
  }

  async function act(work: () => Promise<void>): Promise<boolean> {
    if (pending || !api) return false;
    pending = true;
    failure = undefined;
    status = '';
    try {
      await work();
      return true;
    } catch (error) {
      failure = { error };
      return false;
    } finally {
      pending = false;
    }
  }

  async function changed() {
    await reload();
    onChanged?.(read);
  }

  function say(text: string) {
    status = text;
  }

  async function focusAfter(target: () => HTMLElement | undefined) {
    await tick();
    target()?.focus();
  }

  // --- authenticator app ---------------------------------------------------------------------------------------

  function startTotp(replace = false) {
    replacing = replace;
    failure = undefined;
    status = '';
    name = ui.t('kit.security.default_totp_name');
    code = '';
    missing = false;
    own(current);
    enrolment = { kind: 'totp', phase: 'name' };
    void focusAfter(() => panel?.querySelector<HTMLElement>('[data-kit-initial]') ?? undefined);
  }

  async function beginTotp(event: SubmitEvent) {
    event.preventDefault();
    const label = name.trim() || ui.t('kit.security.default_totp_name');
    own(current);
    let begun = false;
    const ok = await act(async () => {
      // A replacement from a recovery session needs no proof of the factor that is lost: the host takes the session itself.
      if (!replacing && (await proveChange()) === 'closed') return;
      if (!replacing && (await provePrimary({ enrollment: 'totp', name: label })) === 'closed') return;
      begun = true;
      await openTotp(label);
    });
    if (ok && begun) void focusAfter(() => panel?.querySelector<HTMLElement>('[data-kit-initial]') ?? undefined);
  }

  // The authenticator begin (with its step-up, rerun once by `guarded`) and the key it delivers once.
  async function openTotp(label: string) {
    const begin = () => api!.operation<{ sharedSecret?: string; provisioningUri?: string; expiresAt?: string }>('/factors/totp/enrollment', { name: label });
    const { value } = replacing ? await beginReplacement(begin) : (await guarded(begin, true)).value;
    if (typeof value?.sharedSecret !== 'string' || typeof value.provisioningUri !== 'string') throw new TypeError('The enrollment answer has no secret.');
    // Without an image the secret and the address below are enough.
    const image = await drawnQr(render, value.provisioningUri);
    const expiresAt = value.expiresAt ? Date.parse(value.expiresAt) : Number.NaN;
    enrolment = { kind: 'totp', phase: 'code', secret: value.sharedSecret, address: value.provisioningUri, image, expiresAt: Number.isNaN(expiresAt) ? undefined : expiresAt };
  }

  // The BFF sends a proof it still holds with the begin, and a second factor's raises the request above the recovery
  // code, where the host refuses a replacement. That attempt spent the proof: the begin goes once more without it.
  async function beginReplacement<T>(begin: () => Promise<T>): Promise<T> {
    const held = (await api!.state().catch(() => undefined))?.stepUpProof !== undefined;
    try {
      return await begin();
    } catch (error) {
      if (!held || destroyed || !refusesReplacement(error)) throw error;
      return begin();
    }
  }

  const totpId = () => factors?.find((factor) => factor.method === 'totp')?.id;

  async function completeTotp(event: SubmitEvent) {
    event.preventDefault();
    if (pending || enrolment?.kind !== 'totp' || enrolment.phase !== 'code') return;
    if (code.trim() === '') {
      missing = true;
      return;
    }
    missing = false;
    const ok = await act(async () => {
      try {
        const { value } = await api!.operation<{ signInAgainForMfa?: boolean }>('/factors/totp/enrollment/complete', { code: code.trim() });
        enrolment = undefined;
        signInAgain = value?.signInAgainForMfa === true;
        if (replacing) replaced = true;
        say(ui.t(replacing ? 'kit.security.replace_done' : 'kit.security.totp_done'));
      } finally {
        code = '';
      }
    });
    if (!ok && replacing && failure && isOutcomeUnknown(failure.error)) {
      // The step is over: a second try of the same code could only be refused. The methods are read again, and the app
      // listed for the same session says which one the account has.
      const before = totpId();
      failure = { ...failure, lost: 'unknown' };
      enrolment = undefined;
      await reload();
      const after = sessionOf(current) === enrolSession ? totpId() : undefined;
      if (before !== undefined && after !== undefined) {
        if (after === before) failure = { ...failure, lost: 'kept' };
        else {
          failure = undefined;
          replaced = true;
          say(ui.t('kit.security.replace_done'));
          onChanged?.(read);
        }
      }
      void focusAfter(() => listHeading);
    }
    if (ok) {
      await changed();
      void focusAfter(() => listHeading);
    }
  }

  // --- passkey -------------------------------------------------------------------------------------------------

  function startPasskey() {
    failure = undefined;
    status = '';
    name = ui.t('kit.security.default_passkey_name');
    own(current);
    enrolment = { kind: 'passkey', phase: 'name' };
    void focusAfter(() => panel?.querySelector<HTMLElement>('[data-kit-initial]') ?? undefined);
  }

  // The passkey enrollment runs through the Kit's controller: the begin (with its step-up, rerun once by `guarded`),
  // one automatic browser ceremony and the completion. When the browser refuses that automatic attempt for lack of the
  // person's own press (Safari, iOS after a verification dialog), the controller keeps the begin's options and the
  // panel asks for a press, which reuses them: no second begin, no second verification. The kept options belong to the
  // session that began them and to their own lifetime; past either, they are dropped and nothing completes.
  type PasskeyOptions = { publicKey: unknown; expiresAt?: string };
  let passkeyLabel = '';
  let lastError: unknown;
  let lastSteppedUp = false;
  let watch: ReturnType<typeof setInterval> | undefined;
  let watchTicks = 0;

  const enrollment = createPasskeyEnrollment<PasskeyOptions>({
    begin: async () => {
      const { value: answer, steppedUp } = await guarded(() => api!.operation<{ publicKey: unknown; expiresAt?: string }>('/factors/passkeys/enrollment'), true);
      if (steppedUp) lastSteppedUp = true;
      const expiresAt = answer.value?.expiresAt;
      return { publicKey: answer.value?.publicKey, ...(typeof expiresAt === 'string' ? { expiresAt } : {}) };
    },
    create: (options, signal) => createPasskey(options.publicKey, { signal }),
    complete: async (credential) => {
      const { value } = await api!.operation<{ signInAgainForMfa?: boolean }>('/factors/passkeys/enrollment/complete', { credential, name: passkeyLabel });
      signInAgain = value?.signInAgainForMfa === true;
      return true;
    },
    fail: (error) => {
      lastError = error;
    },
  });

  const sessionOf = (state: CeremonyAuthState | undefined) => (state?.status === 'authenticated' ? state.identity.session.id : undefined);

  function stopWatch() {
    if (watch !== undefined) clearInterval(watch);
    watch = undefined;
  }

  // Drops options held for a press: expired, or begun under another session. Nothing they began can complete. Only an
  // expiry under the same session asks the BFF to drop its challenge: after a session change the BFF context (shared by
  // the browser's tabs) belongs to the new session, whose pending login, step-up proof or enrollment a cancel would
  // end, and the old session's challenge is already gone there.
  function dropPending(reason: 'expired' | 'session') {
    stopWatch();
    enrollment.reset();
    if (enrolment?.kind !== 'passkey') return;
    enrolment = undefined;
    failure = undefined;
    say(ui.t('kit.error.flow_expired'));
    if (reason === 'expired') {
      void sameSession().then((same) => {
        if (same) dropServerWork();
      });
    }
  }

  // Asks the BFF whether the session and binding that began the enrollment are still the ones signed in.
  async function sameSession(): Promise<boolean> {
    if (destroyed) return false;
    try {
      read = await api!.state();
    } catch {
      return false;
    }
    return !destroyed && enrolSession !== undefined && sessionOf(read) === enrolSession && (enrolBinding === undefined || read?.binding === enrolBinding);
  }

  // While options wait for a press: their lifetime every second, the session every five and when the page comes back.
  function startWatch() {
    stopWatch();
    watchTicks = 0;
    watch = setInterval(() => {
      if (!enrollment.ready) return dropPending('expired');
      if (++watchTicks % 5 === 0) void sameSession().then((same) => !same && dropPending('session'));
    }, 1000);
  }

  $effect(() => {
    // A state the host or a read hands the panel that names another session (or none), or another binding, ends a held
    // enrollment.
    const now = sessionOf(current);
    const moved = now !== enrolSession || (enrolBinding !== undefined && current?.binding !== enrolBinding);
    if (enrolment?.kind === 'passkey' && enrolment.phase === 'ready' && moved) dropPending('session');
  });

  function onVisible() {
    if (document.visibilityState === 'visible' && enrolment?.kind === 'passkey' && enrolment.phase === 'ready') void sameSession().then((same) => !same && dropPending('session'));
  }

  async function beginPasskey(event: SubmitEvent) {
    event.preventDefault();
    passkeyLabel = name.trim() || ui.t('kit.security.default_passkey_name');
    own(current);
    await runPasskey(async () => {
      const asked = await proveChange();
      if (asked === 'closed') return 'closed';
      const proof = await provePrimary({ enrollment: 'passkey', name: passkeyLabel });
      return proof === 'closed' ? 'closed' : proof === 'proven' || asked === 'proven';
    });
  }

  // `prove` runs first: `closed` begins nothing; `true` when a dialog or a page load spent the press the browser
  // wants for the passkey, as a step-up at the begin does.
  async function runPasskey(prove: () => Promise<boolean | 'closed'>) {
    let ok = false;
    await act(async () => {
      lastError = undefined;
      lastSteppedUp = false;
      const proof = await prove();
      if (proof === 'closed') return;
      lastSteppedUp = proof;
      ok = await enrollment.run();
      if (ok) return;
      // After a verification the browser may want the person's own press: keep the options for it.
      if (lastSteppedUp && enrollment.ready) {
        enrolment = { kind: 'passkey', phase: 'ready' };
        startWatch();
        return;
      }
      enrollment.reset();
      if (lastError !== undefined) throw lastError;
    });
    if (ok) {
      enrolment = undefined;
      say(ui.t('kit.security.passkey_done'));
      await changed();
      void focusAfter(() => listHeading);
    } else if (enrolment?.kind === 'passkey' && enrolment.phase === 'ready') void focusAfter(() => panel?.querySelector<HTMLElement>('[data-kit-initial]') ?? undefined);
  }

  async function finishPasskey() {
    if (enrolment?.kind !== 'passkey' || enrolment.phase !== 'ready') return;
    let ok = false;
    let dropped: 'expired' | 'session' | undefined;
    await act(async () => {
      // Fenced before the ceremony: the same session, and options still alive. The run then reuses them; it never
      // begins again.
      if (!(await sameSession())) {
        dropped = 'session';
        return;
      }
      if (!enrollment.ready) {
        dropped = 'expired';
        return;
      }
      lastError = undefined;
      ok = await enrollment.run();
      if (ok) return;
      if (!enrollment.ready) {
        stopWatch();
        enrolment = undefined;
      }
      if (lastError !== undefined) throw lastError;
    });
    if (dropped) dropPending(dropped);
    if (ok) {
      stopWatch();
      enrolment = undefined;
      say(ui.t('kit.security.passkey_done'));
      await changed();
      void focusAfter(() => listHeading);
    }
  }

  function cancelEnrolment() {
    stopWatch();
    enrollment.reset();
    enrolment = undefined;
    code = '';
    failure = undefined;
    status = '';
    // The BFF keeps a challenge until it expires or is dropped; dropping it is best effort.
    dropServerWork();
    void focusAfter(() => listHeading);
  }

  // --- factors, recovery codes, sessions -----------------------------------------------------------------------

  async function removeFactor(factor: SecurityFactor) {
    // Under MatchRemoved a passkey is removed with a passkey (the host asks that of a user-verified one).
    const level = factor.method === 'passkey' && change?.removalLevel === 'matchRemoved' && passkeysOk ? 'phishingResistant' : 'multiFactor';
    if ((await proveChange(level)) === 'closed') throw declined();
    await api!.operation('/factors/remove', { factorId: factor.id }, { method: 'DELETE' });
    // The list is current before the dialog closes, so focus can return to a place that still exists.
    await changed();
  }

  function startRename(factor: SecurityFactor) {
    failure = undefined;
    status = '';
    renaming = { id: factor.id, name: factor.name ?? '', missing: false };
    void focusAfter(() => panel?.querySelector<HTMLElement>('[data-kit-rename]') ?? undefined);
  }

  function endRename() {
    renaming = undefined;
    failure = undefined;
    void focusAfter(() => listHeading);
  }

  async function renameFactor(event: SubmitEvent) {
    event.preventDefault();
    if (!renaming || pending) return;
    const { id: factorId } = renaming;
    const name = renaming.name.trim();
    if (name === '') {
      renaming.missing = true;
      return;
    }
    if (!(await act(async () => void (await guarded(() => api!.operation('/factors/rename', { factorId, name })))))) return;
    endRename();
    await changed();
    say(ui.t('kit.security.renamed'));
  }

  async function generateCodes(): Promise<string[]> {
    if ((await proveChange()) === 'closed') throw declined();
    const { value } = await api!.operation<{ codes?: unknown }>('/factors/recovery-codes');
    if (!Array.isArray(value?.codes) || !value.codes.every((item) => typeof item === 'string')) throw new TypeError('The recovery codes answer has no codes.');
    return value.codes as string[];
  }

  function savedCodes() {
    codes = undefined;
    codesAt = '';
    // Without `recoveryCodes` the section goes with the codes.
    void focusAfter(() => (recoveryCodes ? codesHeading : listHeading));
    void changed();
  }

  // This browser's session ended: what the BFF answered, for the panel to show once the dialog has closed.
  let left: CeremonyAuthState | undefined;

  function signingOut(answer: CeremonyAnswer) {
    left = answer.state && answer.state.status !== 'authenticated' ? answer.state : { status: 'anonymous', csrf: current?.csrf ?? '' };
    onSignedOut?.();
  }

  // Shows nothing of the account any more, whether or not the product goes to another page, and says why.
  async function signedOut() {
    const state = left;
    if (!state) return false;
    left = undefined;
    await tick();
    read = state;
    enrolment = undefined;
    renaming = undefined;
    codes = undefined;
    signInAgain = false;
    factors = null;
    live = null;
    say(ui.t('kit.error.sign_in_required'));
    await focusAfter(() => listHeading);
    return true;
  }

  async function revoke(path: '/session/revoke-others' | '/session/revoke-all') {
    const answer: CeremonyAnswer = await api!.operation(path);
    if (path === '/session/revoke-all') {
      signingOut(answer);
      return;
    }
    if (answer.state) read = answer.state;
    await loadSessions();
  }

  // Forgets the grant this device holds, or every grant of the person (Tasselli 0.34). The BFF drops its own cookie too; the
  // state that comes back says whether this device is still remembered. Every session stays.
  async function forget(path: '/remembered-factors/forget' | '/remembered-factors/forget-all') {
    const answer: CeremonyAnswer = await api!.operation(path);
    if (answer.state) read = answer.state;
  }

  // Ends one listed session. The BFF signs this browser's own out through logout, with no step-up.
  async function endSession(entry: SecuritySession) {
    const answer: CeremonyAnswer = await api!.operation('/session/revoke', { sessionId: entry.id });
    if (entry.current || (answer.state && answer.state.status !== 'authenticated')) {
      signingOut(answer);
      return;
    }
    if (answer.state) read = answer.state;
    // The list is current before the dialog closes, so focus can return to a place that still exists.
    await loadSessions();
  }

  // The panel is inert while a dialog is open: what the person should hear is said once the dialog has closed.
  async function saidAfterClose(text: string) {
    await tick();
    say(text);
  }

  const dateText = (instant: string) => {
    const at = Date.parse(instant);
    return Number.isNaN(at) ? instant : new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: 'medium' }).format(at);
  };
  const timeText = (at: number) => new Intl.DateTimeFormat(document.documentElement.lang || undefined, { timeStyle: 'short' }).format(at);
  // A Tasselli code is 32 hex characters: shown, copied and saved in groups of four split by a space, as the email code
  // field groups its digits. Tasselli strips spaces and hyphens from a typed code. Any other shape stays as it came.
  const grouped = (value: string) => (/^[0-9A-Fa-f]{32}$/.test(value) ? value.match(/.{4}/g)!.join(' ') : value);
  const codesFilename = $derived(recoveryCodesFilename || 'recovery-codes.txt');
  const codesText = (list: string[]) => list.map(grouped).join('\n');
  // The file: a short header (the product, the account, when, that each code works once), a blank line, one code per
  // line, LF line ends and a final one.
  const codesFile = (list: string[]) =>
    [
      appName ? ui.t('kit.security.codes_file_app', { app: appName }) : ui.t('kit.security.codes_title'),
      ...(account ? [ui.t('kit.security.codes_file_account', { account })] : []),
      ui.t('kit.security.codes_file_date', { date: instantText(codesAt) }),
      ui.t('kit.security.codes_file_once'),
      '',
      codesText(list),
      '',
    ].join('\n');
  const factorName = (factor: SecurityFactor) => factor.name || methodNames[factor.method] || factor.method;

  // Client-supplied text, shortened by characters (never inside a surrogate pair) and shown as text only.
  const clip = (value: string, max: number) => {
    const chars = Array.from(value);
    return chars.length > max ? `${chars.slice(0, max - 3).join('')}...` : value;
  };
  // A device or method name may carry bidi format characters (Tasselli refuses only control characters): inside a sentence (a
  // dialog title, an accessible name) it goes through `isolate`, as `<bdi>` does in the row, so it cannot reorder the words around it.
  const sessionName = (entry: SecuritySession) =>
    clip(entry.loginInformation?.deviceName ?? ui.t(entry.profile === 'browser' ? 'kit.security.session_browser' : 'kit.security.session_app'), 60);
  const instantText = (instant: string) => {
    try {
      const text = formatter?.(instant);
      if (text) return text;
    } catch {
      // The browser's own formatting below.
    }
    const at = Date.parse(instant);
    return Number.isNaN(at) ? instant : new Intl.DateTimeFormat(document.documentElement.lang || undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(at);
  };
</script>

<svelte:document onvisibilitychange={onVisible} />

<!-- One feedback line: inside the enrollment the person is working on (a provider's refusal included), else at the end. -->
{#snippet feedback()}<Feedback id="{id}-error" error={errorText} code={failure ? traceOf(failure.error) : undefined} status={status || (pending ? ui.t('kit.confirm.working') : '')} />{/snippet}

<div class={['kit-security', className]} bind:this={panel} aria-busy={pending}>
  {#if elsewhere}
    <p class="kit-security__notice" role="note">{ui.t('kit.security.factor_elsewhere')}</p>
  {:else if identity?.mfa.setupRequired}
    <p class="kit-security__notice" role="note">{ui.t('kit.security.setup_required')}</p>
  {:else if identity?.degradedRecovery}
    <p class="kit-security__notice" role="note">{ui.t(recoveryCodes ? 'kit.security.degraded_recovery' : 'kit.security.degraded_recovery_no_codes')}</p>
  {/if}
  {#if signInAgain}<p class="kit-security__notice" role="note">{ui.t('kit.security.sign_in_again')}</p>{/if}

  <section class="kit-security__section" aria-labelledby="{id}-methods">
    <svelte:element this={Heading} id="{id}-methods" bind:this={listHeading} tabindex="-1" class="kit-security__title">{ui.t('kit.security.methods_title')}</svelte:element>
    <p class="kit-security__text">{ui.t('kit.security.methods_text')}</p>

    {#if identity}
      <dl class="kit-security__summary">
        <div><dt>{ui.t('kit.security.summary_password')}</dt><dd>{identity.factors.password ? ui.t('kit.security.on') : ui.t('kit.security.off')}</dd></div>
        <div><dt>{ui.t('kit.security.summary_totp')}</dt><dd>{identity.factors.totp ? ui.t('kit.security.on') : ui.t('kit.security.off')}</dd></div>
        <div><dt>{ui.t('kit.security.summary_passkeys')}</dt><dd>{identity.factors.passkeys > 0 ? ui.t('kit.security.passkey_count', { count: identity.factors.passkeys }) : ui.t('kit.security.off')}</dd></div>
        {#if recoveryCodes}<div><dt>{ui.t('kit.security.summary_codes')}</dt><dd>{identity.factors.recoveryCodes ? ui.t('kit.security.on') : ui.t('kit.security.off')}</dd></div>{/if}
      </dl>
      {#if identity.access}
        <p class="kit-security__text kit-security__network">{identity.access.zone ? ui.t('kit.security.network_recognized', { name: isolate(identity.access.zone.displayName) }) : ui.t('kit.security.network_outside')}</p>
      {/if}
    {/if}

    {#if !identity}
      <!-- No person in the state: no list and no action. -->
    {:else if factors === undefined}
      <p class="kit-security__text">{ui.t('kit.security.loading')}</p>
    {:else if factors === null}
      <p class="kit-security__text">{ui.t('kit.security.load_failed')}</p>
      <Button small onclick={reload}>{ui.t('kit.security.retry')}</Button>
    {:else if factors.length === 0}
      {#if empty}{@render empty()}{:else}<p class="kit-security__text">{ui.t('kit.security.none')}</p>{/if}
    {:else}
      <ul class="kit-security__factors">
        {#each factors as factor (factor.id)}
          {@const label = factorName(factor)}
          {@const method = methodNames[factor.method] ?? factor.method}
          {@const added = dateText(factor.createdAt)}
          {@const used = factor.lastUsedAt ? dateText(factor.lastUsedAt) : undefined}
          <li class="kit-security__factor">
            <div>
              {#if factorRow}
                {@render factorRow({ factor, label, method, added, used })}
              {:else}
                <strong dir="auto">{label}</strong>
                <span class="kit-security__meta">{used ? ui.t('kit.security.factor_meta_used', { method, date: added, used }) : ui.t('kit.security.factor_meta', { method, date: added })}</span>
              {/if}
            </div>
            {#if renameFactors && renaming?.id === factor.id}
              <form class="kit-security__form" method="POST" onsubmit={renameFactor}>
                <Field label={ui.t('kit.security.method_name')} name="{id}-rename" bind:value={renaming.name} maxlength={80} error={renaming.missing ? ui.t('kit.error.required') : undefined} oninput={() => renaming && (renaming.missing = false)} data-kit-rename />
                <div class="kit-security__actions">
                  <Button type="submit" tone="primary" aria-disabled={pending}>{ui.t('kit.security.rename_save')}</Button>
                  <Button aria-disabled={pending} onclick={() => !pending && endRename()}>{ui.t('kit.security.cancel')}</Button>
                </div>
              </form>
            {:else if renameFactors}
              <Button small aria-disabled={busy} aria-label={ui.t('kit.security.rename_label', { name: isolate(label) })} onclick={() => !busy && startRename(factor)}>{ui.t('kit.security.rename')}</Button>
            {/if}
            <ConfirmDialog
              title={ui.t('kit.security.remove_title', { name: isolate(label) })}
              description={ui.t('kit.security.remove_text')}
              confirmLabel={ui.t('kit.security.remove')}
              tone="danger"
              requiresStepUp
              isStepUp={changeRefusal}
              stepUp={changeStepUp}
              item={factor.id}
              action={() => removeFactor(factor)}
              onDone={() => saidAfterClose(ui.t('kit.security.removed'))}
              returnFocus={() => listHeading}
            >
              {#snippet trigger(props)}
                {#if canRemoveFactor?.(factor) ?? true}<Button small tone="danger" {...props} aria-label={ui.t('kit.security.remove_label', { name: isolate(label) })}>{ui.t('kit.security.remove')}</Button>{/if}
              {/snippet}
            </ConfirmDialog>
          </li>
        {/each}
      </ul>
    {/if}

    {#if identity && !enrolment}
      {#if actions}
        {@render actions({ addTotp: canAddTotp ? () => !busy && startTotp() : undefined, addPasskey: canAddPasskey ? () => !busy && startPasskey() : undefined, replaceTotp: canReplaceTotp ? () => !busy && startTotp(true) : undefined, busy })}
      {:else}
        <div class="kit-security__actions">
          {#if canAddTotp}<Button aria-disabled={busy} onclick={() => !busy && startTotp()}>{ui.t('kit.security.add_totp')}</Button>{/if}
          {#if canReplaceTotp}<Button aria-disabled={busy} onclick={() => !busy && startTotp(true)}>{ui.t('kit.security.replace_totp')}</Button>{/if}
          {#if canAddPasskey}<Button aria-disabled={busy} onclick={() => !busy && startPasskey()}>{ui.t('kit.security.add_passkey')}</Button>{/if}
        </div>
      {/if}
      {#if allowed.includes('totp') && hasTotp && !canReplaceTotp}<p class="kit-security__text">{ui.t('kit.security.totp_exists')}</p>{/if}
      {#if allowed.includes('passkey') && !passkeysOk}<p class="kit-security__text">{ui.t('kit.passkey.unsupported')}</p>{/if}
    {/if}
  </section>

  {#if enrolment?.kind === 'totp'}
    <section class="kit-security__section kit-security__enrol" aria-labelledby="{id}-totp">
      <svelte:element this={SubHeading} id="{id}-totp" class="kit-security__title">{ui.t(replacing ? 'kit.security.replace_title' : 'kit.security.totp_title')}</svelte:element>
      {#if replacing}<p class="kit-security__text">{ui.t('kit.security.replace_text')}</p>{/if}
      {#if enrolment.phase === 'name'}
        <form class="kit-security__form" method="POST" onsubmit={beginTotp}>
          <Field label={ui.t('kit.security.method_name')} name="{id}-name" bind:value={name} maxlength={128} hint={ui.t('kit.security.method_name_hint')} data-kit-initial />
          <div class="kit-security__actions">
            <Button type="submit" tone="primary" aria-disabled={pending}>{ui.t('kit.security.continue')}</Button>
            <Button aria-disabled={pending} onclick={() => !pending && cancelEnrolment()}>{ui.t('kit.security.cancel')}</Button>
          </div>
        </form>
      {:else}
        <p class="kit-security__text">{ui.t('kit.security.totp_scan')}</p>
        {#if enrolment.image}<img class="kit-security__qr" src={enrolment.image} alt={ui.t('kit.security.qr_alt')} width="180" height="180" />{/if}
        <p class="kit-security__text">{ui.t('kit.security.totp_enter_key')}</p>
        <CopyValue name={ui.t('kit.security.secret_name')} value={enrolment.secret} />
        {#if !enrolment.image}
          <p class="kit-security__text">{ui.t('kit.security.totp_enter_address')}</p>
          <CopyValue name={ui.t('kit.security.address_name')} value={enrolment.address} />
        {/if}
        {#if enrolment.expiresAt}<p class="kit-security__meta">{ui.t('kit.auth.valid_until', { time: timeText(enrolment.expiresAt) })}</p>{/if}
        <form class="kit-security__form" method="POST" onsubmit={completeTotp}>
          <Field label={ui.t('kit.auth.code_totp')} name="{id}-code" bind:value={code} autocomplete="one-time-code" inputmode="numeric" maxlength={64} error={missing ? ui.t('kit.error.required') : undefined} aria-describedby={failure && edited !== failure ? `${id}-error` : undefined} oninput={() => ((missing = false), (edited = failure))} data-kit-initial />
          <div class="kit-security__actions">
            <Button type="submit" tone="primary" aria-disabled={pending}>{ui.t('kit.security.totp_verify')}</Button>
            <Button aria-disabled={pending} onclick={() => !pending && cancelEnrolment()}>{ui.t('kit.security.cancel')}</Button>
          </div>
        </form>
      {/if}
      {@render feedback()}
    </section>
  {:else if enrolment?.kind === 'passkey'}
    <section class="kit-security__section kit-security__enrol" aria-labelledby="{id}-passkey">
      <svelte:element this={SubHeading} id="{id}-passkey" class="kit-security__title">{ui.t('kit.security.passkey_title')}</svelte:element>
      {#if enrolment.phase === 'name'}
        <form class="kit-security__form" method="POST" onsubmit={beginPasskey}>
          <p class="kit-security__text">{ui.t('kit.security.passkey_text')}</p>
          <Field label={ui.t('kit.security.method_name')} name="{id}-name" bind:value={name} maxlength={128} hint={ui.t('kit.security.method_name_hint')} data-kit-initial />
          <div class="kit-security__actions">
            <Button type="submit" tone="primary" aria-disabled={pending}>{ui.t('kit.security.add_passkey')}</Button>
            <Button aria-disabled={pending} onclick={() => !pending && cancelEnrolment()}>{ui.t('kit.security.cancel')}</Button>
          </div>
        </form>
      {:else}
        <p class="kit-security__text">{ui.t('kit.security.passkey_ready')}</p>
        <div class="kit-security__actions">
          <Button tone="primary" aria-disabled={pending} onclick={() => !pending && finishPasskey()} data-kit-initial>{ui.t('kit.security.passkey_create')}</Button>
          <Button aria-disabled={pending} onclick={() => !pending && cancelEnrolment()}>{ui.t('kit.security.cancel')}</Button>
        </div>
      {/if}
      {@render feedback()}
    </section>
  {/if}

  <!-- New codes on screen stay until they are saved: the old ones are gone already. -->
  {#if recoveryCodes || codes}
    <section class="kit-security__section" aria-labelledby="{id}-codes">
      <svelte:element this={Heading} id="{id}-codes" bind:this={codesHeading} tabindex="-1" class="kit-security__title">{ui.t('kit.security.codes_title')}</svelte:element>
      <p class="kit-security__text">{ui.t('kit.security.codes_text')}</p>
      {#if codes}
        <p class="kit-security__text"><strong>{ui.t('kit.security.codes_shown')}</strong></p>
        {@const list = codes}
        <CopyValue class="kit-security__codebox" name={ui.t('kit.security.codes_name')} value={codesText(list)} download={{ filename: codesFilename, content: () => codesFile(list) }}>
          <ul class="kit-security__codes" aria-label={ui.t('kit.security.codes_list')}>
            {#each list as item, index (index)}<li><code>{#each grouped(item).split(' ') as part, at (at)}{#if at > 0}{' '}{/if}<span class="kit-security__group">{part}</span>{/each}</code></li>{/each}
          </ul>
        </CopyValue>
        <div class="kit-security__actions"><Button tone="primary" onclick={savedCodes}>{ui.t('kit.security.codes_saved')}</Button></div>
      {:else if hasSecondFactor}
        <ConfirmDialog
          title={ui.t('kit.security.codes_confirm_title')}
          description={identity?.factors.recoveryCodes ? ui.t('kit.security.codes_confirm_text') : undefined}
          label={ui.t('kit.security.codes_generate')}
          confirmLabel={ui.t('kit.security.codes_confirm')}
          requiresStepUp
          isStepUp={changeRefusal}
          stepUp={changeStepUp}
          action={generateCodes}
          onDone={(value) => {
            codes = value as string[];
            codesAt = new Date().toISOString();
            void focusAfter(() => codesHeading);
          }}
          returnFocus={() => codesHeading}
        />
      {:else if identity}
        <p class="kit-security__text">{ui.t('kit.security.codes_need_factor')}</p>
      {/if}
    </section>
  {/if}

  {#if identity?.access?.rememberedFactor}
    {@const remembered = identity.access.rememberedFactor}
    <section class="kit-security__section" aria-labelledby="{id}-remembered">
      <svelte:element this={Heading} id="{id}-remembered" tabindex="-1" class="kit-security__title">{ui.t('kit.security.remembered_title')}</svelte:element>
      <p class="kit-security__text">{ui.t('kit.security.remembered_text')}</p>
      <p class="kit-security__text kit-security__remembered">
        {#if !remembered.active}
          {ui.t('kit.security.remembered_not_here')}
        {:else if remembered.expiresAt && !Number.isNaN(Date.parse(remembered.expiresAt))}
          {ui.t('kit.security.remembered_here', { date: dateText(remembered.expiresAt) })}
        {:else}
          {ui.t('kit.security.remembered_here_open')}
        {/if}
        {#if remembered.active && remembered.scope}{remembered.scope === 'anyNetwork' ? ui.t('kit.security.remembered_any') : ui.t('kit.security.remembered_zone')}{/if}
      </p>
      <div class="kit-security__actions">
        {#if remembered.active}
          <ConfirmDialog
            title={ui.t('kit.security.forget_device_title')}
            description={ui.t('kit.security.forget_device_text')}
            label={ui.t('kit.security.forget_device')}
            confirmLabel={ui.t('kit.security.forget_confirm')}
            action={() => forget('/remembered-factors/forget')}
            onDone={() => saidAfterClose(ui.t('kit.security.forget_device_done'))}
          />
        {/if}
        <ConfirmDialog
          title={ui.t('kit.security.forget_all_title')}
          description={ui.t('kit.security.forget_all_text')}
          label={ui.t('kit.security.forget_all')}
          confirmLabel={ui.t('kit.security.forget_confirm')}
          requiresStepUp
          action={() => forget('/remembered-factors/forget-all')}
          onDone={() => saidAfterClose(ui.t('kit.security.forget_all_done'))}
        />
      </div>
    </section>
  {/if}

  {#if sessions && identity}
    <section class="kit-security__section" aria-labelledby="{id}-sessions">
      <svelte:element this={Heading} id="{id}-sessions" bind:this={sessionsHeading} tabindex="-1" class="kit-security__title">{ui.t('kit.security.sessions_title')}</svelte:element>
      <p class="kit-security__text">{ui.t('kit.security.sessions_text')}</p>
      <!-- Mounted with the section, so a screen reader hears the list load, fail or come back empty. -->
      <p class="kit-security__text kit-security__live" role="status">{live === undefined ? ui.t('kit.security.sessions_loading') : live === 'failed' ? ui.t('kit.security.sessions_failed') : live?.length === 0 ? ui.t('kit.security.sessions_none') : ''}</p>
      {#if live === 'failed'}
        <Button small onclick={loadSessions}>{ui.t('kit.security.retry')}</Button>
      {:else if live && live.length > 0}
        <ul class="kit-security__factors">
          {#each live as entry (entry.id)}
            {@const name = sessionName(entry)}
            {@const isolated = isolate(name)}
            {@const named = entry.impersonation ? `${isolated} (${ui.t('kit.security.session_support')})` : isolated}
            {@const created = instantText(entry.createdAt)}
            {@const agent = entry.loginInformation?.userAgent}
            <li class="kit-security__factor">
              <div>
                <strong><bdi>{name}</bdi></strong>
                {#if entry.current || entry.impersonation}
                  <span class="kit-security__marks">
                    {#if entry.current}<span class="kit-security__mark">{ui.t('kit.security.session_current')}</span>{/if}
                    {#if entry.impersonation}<span class="kit-security__mark">{ui.t('kit.security.session_support')}</span>{/if}
                  </span>
                {/if}
                <span class="kit-security__meta">{ui.t('kit.security.session_meta', { created, active: instantText(entry.lastRefreshedAt) })}</span>
                {#if agent}<span class="kit-security__meta"><bdi>{clip(agent, 90)}</bdi></span>{/if}
              </div>
              {#if entry.current}
                <ConfirmDialog
                  title={ui.t('kit.security.session_current_title')}
                  description={ui.t('kit.security.session_current_text')}
                  confirmLabel={ui.t('kit.security.revoke_confirm')}
                  item={entry.id}
                  action={() => endSession(entry)}
                  onDone={signedOut}
                >
                  {#snippet trigger(props)}
                    <Button small {...props} aria-label={ui.t('kit.security.session_current_label')}>{ui.t('kit.security.revoke_confirm')}</Button>
                  {/snippet}
                </ConfirmDialog>
              {:else}
                <ConfirmDialog
                  title={ui.t('kit.security.session_revoke_title', { name: isolated })}
                  description={ui.t('kit.security.session_revoke_text')}
                  confirmLabel={ui.t('kit.security.revoke_confirm')}
                  requiresStepUp
                  item={entry.id}
                  action={() => endSession(entry)}
                  onDone={async () => !(await signedOut()) && saidAfterClose(ui.t('kit.security.session_revoked'))}
                  returnFocus={() => sessionsHeading}
                >
                  {#snippet trigger(props)}
                    <Button small {...props} aria-label={ui.t('kit.security.session_revoke_label', { name: named, date: created })}>{ui.t('kit.security.revoke_confirm')}</Button>
                  {/snippet}
                </ConfirmDialog>
              {/if}
            </li>
          {/each}
        </ul>
        <p class="kit-security__text">{ui.t('kit.security.sessions_scope')}</p>
      {/if}
      <div class="kit-security__actions">
        <ConfirmDialog
          title={ui.t('kit.security.revoke_others_title')}
          description={ui.t('kit.security.revoke_others_text')}
          label={ui.t('kit.security.revoke_others')}
          confirmLabel={ui.t('kit.security.revoke_confirm')}
          requiresStepUp
          action={() => revoke('/session/revoke-others')}
          onDone={() => saidAfterClose(ui.t('kit.security.revoked_others'))}
        />
        <ConfirmDialog
          title={ui.t('kit.security.revoke_all_title')}
          description={ui.t('kit.security.revoke_all_text')}
          label={ui.t('kit.security.revoke_all')}
          confirmLabel={ui.t('kit.security.revoke_confirm')}
          tone="danger"
          triggerTone="danger"
          requiresStepUp
          action={() => revoke('/session/revoke-all')}
          onDone={signedOut}
        />
      </div>
    </section>
  {/if}

  {#if !enrolment}{@render feedback()}{/if}
  {#if extra}{@render extra()}{/if}
</div>

<style>
  .kit-security {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-5);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-security__notice {
    margin: 0;
    padding: var(--kit-space-3) var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-warning);
    border-radius: var(--kit-radius);
    background: var(--kit-color-warning-surface);
    color: var(--kit-color-warning);
  }
  .kit-security__section {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-security__enrol {
    padding: var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
  }
  .kit-security__title {
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-security__title:focus {
    outline: none;
  }
  .kit-security__text,
  .kit-security__meta {
    margin: 0;
  }
  .kit-security__meta {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-security__summary {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr));
    gap: var(--kit-space-2) var(--kit-space-4);
    align-self: stretch;
    margin: 0;
  }
  .kit-security__summary div {
    display: flex;
    flex-direction: column;
  }
  .kit-security__summary dt {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-security__summary dd {
    margin: 0;
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-security__factors {
    align-self: stretch;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-security__factor {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-2) var(--kit-space-4);
    padding: var(--kit-space-3) 0;
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
  }
  /* A row without "Remove" keeps its dialog; the empty wrapper must not take a place in the row. */
  .kit-security__factor > :global(.kit-confirm:not(:has(*))) {
    display: none;
  }
  .kit-security__factor > div {
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .kit-security__live:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .kit-security__marks {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-1);
  }
  .kit-security__mark {
    padding: 0 var(--kit-space-2);
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius-small);
    background: var(--kit-color-surface-subtle);
    font-size: var(--kit-font-size-small);
  }
  .kit-security__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-security__form {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
    align-self: stretch;
  }
  .kit-security__form > :global(.kit-field) {
    align-self: stretch;
  }
  /* The renderer draws the code on its own light background: a code on a dark surface cannot be read. */
  .kit-security__qr {
    border-radius: var(--kit-radius-small);
  }
  /* One code per line across the section. A line breaks only between groups of four, never inside one, so a narrow
     screen or large text never scrolls sideways. */
  .kit-security :global(.kit-security__codebox) {
    align-self: stretch;
  }
  .kit-security :global(.kit-security__codebox > .kit-copy__value) {
    flex: 1 1 100%;
  }
  .kit-security__codes {
    display: grid;
    gap: var(--kit-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
    font-size: var(--kit-font-size-small);
  }
  .kit-security__codes code {
    overflow-wrap: normal;
  }
  .kit-security__group {
    white-space: nowrap;
  }
</style>
