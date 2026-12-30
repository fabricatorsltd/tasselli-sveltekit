<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import { runAction, type ActionCall } from './confirm.js';
  import type { CeremonyClient } from './ceremony.js';
  import { getUiContext, setUiContext } from './context.js';
  import { isolate } from '@tasselli/ui-core/isolate';
  import {
    webhookQuery,
    webhookRecoveryPeriods,
    type WebhookAction,
    type WebhookAttempt,
    type WebhookClient,
    type WebhookDelivery,
    type WebhookRecovery,
    type WebhookSecretIssued,
    type WebhookSubscription,
    type WebhookType,
  } from './webhooks.js';
  import Button from './Button.svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import CopyValue from './CopyValue.svelte';
  import DataTable from './DataTable.svelte';
  import Dialog from './Dialog.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import Select from './Select.svelte';
  import type { DataColumn, WebhookSubscriptionsProps } from './props.js';

  // A tenant's outbound webhook endpoints: the list, adding and editing one, enabling and disabling, a test message, a new
  // signing secret (shown once, in a dialog that forgets it when it closes), the delivery log with its attempts and a
  // redelivery, and the recovery of events an endpoint missed. Every write goes through the BFF's webhook routes; a
  // refused one is explained with the code the host answered. A host that steps up its Changes group (add, edit, a new
  // secret, recovery across an address change) gets the provider's step-up dialog, then the same write once more. The
  // BFF holds no secret and the page keeps one only for as long as its dialog is open. With `confirm` the same changes go
  // through a confirmable ConfirmDialog instead, which shows the host's challenge and sends the write again once verified.
  // A host that verifies endpoints (`verifiedAt` in its answers) gets a "Verify" action on an address without a proof: the
  // challenge's result comes later, so the page reads its delivery until it ended and says what it found.
  let { client, scope, typeLabel, formatInstant, headingLevel = 2, onChange, confirm = false, hiddenActions = [], class: className }: WebhookSubscriptionsProps = $props();

  const outer = getUiContext();
  // The provider's context with one text of this screen, for the dialogs below too.
  const ui = setUiContext(() => ({ errorMessage: limitReached }));
  const id = $props.id();
  const api = $derived(client ?? (ui.client as unknown as WebhookClient | undefined));
  const formatter = $derived(formatInstant ?? ui.formatInstant);
  const Heading = $derived(`h${headingLevel}` as 'h2');
  const SubHeading = $derived(`h${Math.min(headingLevel + 1, 6)}` as 'h3');

  // A hidden action is not in the page, and no text points to it. One inside a dialog goes with the action that opens it:
  // `expireSecret` with `update`, `redeliver` with `deliveries`, `recoverAcrossUrlChange` with `recover`. The dialog of the
  // form, of a secret (which holds what is shown only once), of the log and of the recovery stays, when its action is hidden
  // while it is open, until it closes. The confirmation of a row's button, or of "End now", goes with its button.
  const offers = (action: WebhookAction) => !hiddenActions.includes(action);

  // "Remove an endpoint, or a secret, first" is right advice only where both can be done: the limit reached may be either
  // one. The application's own words stay.
  function limitReached(error: unknown): string | undefined {
    if ((error as { code?: unknown } | undefined)?.code !== 'Webhooks.LimitReached' || (offers('remove') && offers('update') && offers('expireSecret'))) return undefined;
    if (outer.known(error) !== undefined) return undefined;
    return outer.lookup('kit.webhooks.error_limit_no_remove') ?? outer.lookup('kit.webhooks.error_limit') ?? outer.t('kit.webhooks.error_limit_no_remove');
  }

  let list = $state<WebhookSubscription[] | 'failed' | undefined>();
  let types = $state<WebhookType[]>([]);
  let typesFailed = $state(false);
  let status = $state('');
  // `load`: the list could not be read, so the next read that works ends it.
  let failure = $state<{ error: unknown; load?: boolean } | undefined>();
  let heading = $state<HTMLElement>();
  let root = $state<HTMLElement>();
  // Every read counts: an answer for an older one is dropped.
  let generation = 0;
  // The challenge of each subscription (by id) while it waits for the endpoint, and what became of one that did not confirm.
  interface Challenge {
    deliveryId: string;
    urlChangedAt: string;
    phase: 'pending' | 'failed' | 'long';
    text?: string;
  }
  let challenges = $state<Record<string, Challenge>>({});
  const polls = new Map<string, ReturnType<typeof setTimeout>>();
  let gone = false;
  const pollEveryMs = 2000;
  const pollRounds = 30;

  interface FormState {
    mode: 'create' | 'edit';
    id?: string;
    version?: number;
    url: string;
    description: string;
    all: boolean;
    selected: string[];
    busy: boolean;
    error?: { error: unknown };
    urlError?: string;
    typesError?: string;
  }
  let form = $state<FormState | undefined>();
  let formOpen = $state(false);

  // The secret lives here and nowhere else, until its dialog closes.
  let secret = $state<{ value: string; fresh: boolean } | undefined>();
  let secretOpen = $state(false);

  interface LogState {
    id: string;
    filter: string;
    items: WebhookDelivery[];
    next: string | null;
    loading: boolean;
    failed?: { error: unknown };
    detail?: { delivery: WebhookDelivery; attempts: WebhookAttempt[] } | 'failed' | 'loading';
    note: string;
    sending?: string;
  }
  let log = $state<LogState | undefined>();
  let logOpen = $state(false);
  let logGeneration = 0;
  let detailGeneration = 0;

  interface RecoveryState {
    id: string;
    period: string;
    across: boolean;
    busy: boolean;
    result?: WebhookRecovery;
    error?: { error: unknown };
  }
  let recovery = $state<RecoveryState | undefined>();
  let recoveryOpen = $state(false);

  const subscriptions = $derived(Array.isArray(list) ? list : []);
  const subscriptionOf = (subscriptionId: string | undefined) => subscriptions.find((item) => item.id === subscriptionId);
  const editing = $derived(form?.mode === 'edit' ? subscriptionOf(form.id) : undefined);
  // The words of the form's dialog, which is in the page while closed too: they never name a hidden "Add".
  const editTexts = $derived(form ? form.mode === 'edit' : !offers('create'));
  const logged = $derived(subscriptionOf(log?.id));
  const recovered = $derived(subscriptionOf(recovery?.id));

  const errorText = $derived.by(() => {
    if (!failure) return '';
    return messageOf(failure.error);
  });

  const messageOf = (error: unknown) => ui.errorMessage(error);

  const traceOf = (error: unknown) => (typeof error === 'object' && error !== null && typeof (error as { traceId?: unknown }).traceId === 'string' ? (error as { traceId: string }).traceId : undefined);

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

  // The address without its query and fragment, which may carry a token the page does not need to repeat.
  function shownUrl(url: string): string {
    try {
      const parsed = new URL(url);
      return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search || parsed.hash ? '...' : ''}`;
    } catch {
      return url;
    }
  }
  const nameOf = (entry: WebhookSubscription) => entry.description ?? shownUrl(entry.url);
  const labelOf = (type: WebhookType) => typeLabel?.(type) ?? type.key;

  onMount(() => {
    void read();
    return () => {
      gone = true;
      for (const timer of polls.values()) clearTimeout(timer);
      polls.clear();
    };
  });

  // A row's action, or "End now", hidden while its button or its confirmation has focus takes both away: focus goes to the
  // heading, or to the one of the secrets inside the edit dialog. What goes inside the open log or recovery leaves focus on
  // that dialog, since the page behind it is inert. Read before the page changes, moved after, and only when it was lost.
  $effect.pre(() => {
    void hiddenActions;
    const focused = document.activeElement;
    const inForm = document.getElementById(`${id}-form`)?.contains(focused);
    const dialog = untrack(() => logOpen || recoveryOpen) ? focused?.closest('dialog') : undefined;
    if (!focused || !(inForm || dialog || root?.contains(focused))) return;
    void tick().then(() => {
      if (focused.isConnected || document.activeElement !== document.body) return;
      (dialog || (inForm && document.getElementById(`${id}-secrets`)) || heading)?.focus();
    });
  });

  // Everything on the screen belongs to one scope. A write counts its scope: once the screen moved to another one, its
  // answer goes nowhere and it is not sent again.
  let epoch = 0;
  let shownScope = untrack(() => scope);
  const never = <T,>() => new Promise<T>(() => {});
  function here<T>(work: Promise<T>): Promise<T> {
    const at = epoch;
    return new Promise((resolve, reject) => void work.then((value) => at === epoch && resolve(value), (error) => at === epoch && reject(error)));
  }

  $effect(() => {
    const next = scope;
    untrack(() => {
      if (next === shownScope) return;
      shownScope = next;
      epoch += 1;
      logGeneration += 1;
      detailGeneration += 1;
      for (const subscriptionId of Object.keys(challenges)) forgetChallenge(subscriptionId);
      list = undefined;
      types = [];
      typesFailed = false;
      status = '';
      form = undefined;
      formOpen = false;
      secret = undefined;
      secretOpen = false;
      log = undefined;
      logOpen = false;
      recovery = undefined;
      recoveryOpen = false;
      confirmation = undefined;
      confirmationOpen = false;
      void read();
    });
  });

  // `quiet` is a read nobody asked for: it leaves the error on the page alone, and one that fails keeps the list.
  async function read(quiet = false) {
    const at = ++generation;
    if (!quiet) failure = undefined;
    if (!api) {
      list = 'failed';
      return;
    }
    if (list === 'failed') list = undefined;
    const query = webhookQuery(scope);
    try {
      const [subscriptionsAnswer, typesAnswer] = await Promise.all([
        api.get<{ subscriptions: WebhookSubscription[] }>(`${ui.apiBase}/webhooks/subscriptions${query}`),
        api.get<{ types: WebhookType[] }>(`${ui.apiBase}/webhooks/types${query}`).catch(() => undefined),
      ]);
      if (at !== generation) return;
      list = subscriptionsAnswer.subscriptions;
      for (const row of list) dropOutdated(row);
      if (failure?.load) failure = undefined;
      typesFailed = typesAnswer === undefined;
      types = typesAnswer?.types ?? [];
    } catch (error) {
      if (at !== generation || (quiet && Array.isArray(list))) return;
      list = 'failed';
      failure = { error, load: true };
    }
  }

  // A write: the path under the BFF's API base, with the scope. A refusal throws the client's error.
  function send(path: string, body: unknown, method: 'POST' | 'PATCH' | 'DELETE'): Promise<unknown> {
    if (!api) return Promise.reject(new TypeError('The webhook screen needs the BFF client.'));
    return here(Promise.resolve(api.operation(`${path}${webhookQuery(scope)}`, body, { method })));
  }

  // A write the host may step up (the Changes group: add, edit, recovery across an address change; a new secret goes
  // through its ConfirmDialog, which does the same). A 409 `Bff.StepUpRequired` goes to the provider's step-up handler,
  // and once the person verified, the same write, scope included, is sent once more. A refusal nobody answered throws,
  // and the dialog shows it.
  async function change(path: string, body: unknown, method: 'POST' | 'PATCH'): Promise<unknown> {
    if (!api) throw new TypeError('The webhook screen needs the BFF client.');
    const client = api;
    const target = `${path}${webhookQuery(scope)}`;
    const at = epoch;
    const outcome = await runAction(() => (at === epoch ? client.operation(target, body, { method }) : never()), { stepUp: ui.stepUp });
    if (at !== epoch) return never();
    if (outcome.status === 'failed') throw outcome.error;
    return outcome.value;
  }

  const subscriptionPath = (entry: { id: string }) => `/webhooks/subscriptions/${encodeURIComponent(entry.id)}`;

  // ---- confirmed changes (`confirm`) ------------------------------------------------------------------------------

  interface Confirmation {
    title: string;
    description?: string;
    confirmLabel: string;
    action: (call?: ActionCall) => Promise<unknown>;
    onDone: (value: unknown) => void | Promise<void>;
  }
  let confirmation = $state<Confirmation | undefined>();
  let confirmationOpen = $state(false);

  // The write of a confirmed change, its scope and body fixed when the person asked for it: the confirmable dialog sends
  // this same request for the challenge and again after the verification. A change whose outcome is unknown (answered
  // once already, `Bff.OneTimeResponseAlreadyDelivered`; lost on the way, `Bff.OutcomeUnknown` or a client failure marked
  // `outcomeUnknown`) comes back as no value, as one the host already completed does.
  function confirmed(path: string, body: unknown, method: 'POST' | 'PATCH'): (call?: ActionCall) => Promise<unknown> {
    const target = `${path}${webhookQuery(scope)}`;
    const client = api;
    const at = epoch;
    return async (call) => {
      if (!client) throw new TypeError('The webhook screen needs the BFF client.');
      if (at !== epoch) return never();
      try {
        return await here(Promise.resolve(client.operation(target, body, { method, ...(call?.confirmable ? { confirmable: true } : {}) })));
      } catch (error) {
        const failed = error as { code?: unknown; outcomeUnknown?: unknown } | undefined;
        if (failed?.code === 'Bff.OneTimeResponseAlreadyDelivered' || failed?.code === 'Bff.OutcomeUnknown' || failed?.outcomeUnknown === true) return undefined;
        throw error;
      }
    };
  }

  function confirmChange(next: Confirmation) {
    confirmation = next;
    confirmationOpen = true;
  }

  // A confirmed change with no answer: done before, or done and lost. Nothing of it is shown; the list is read again.
  async function unknownOutcome() {
    formOpen = false;
    await read();
    await said(ui.t(offers('rotate') ? 'kit.webhooks.confirm_unknown' : 'kit.webhooks.confirm_unknown_no_rotate'));
  }

  // The list again after a check or a refusal: when that takes away the button or the dialog of the row that had focus,
  // focus goes to the button's counterpart, or to the heading when the row is gone. It stays where the person moved it
  // meanwhile.
  async function reread(subscriptionId: string) {
    const row = document.querySelector(`[data-kit-webhook-disable="${subscriptionId}"], [data-kit-webhook-enable="${subscriptionId}"], [data-kit-webhook-verify="${subscriptionId}"]`)?.closest('[role="row"]');
    const focused = row?.contains(document.activeElement);
    await read(true);
    await tick();
    if (!focused || document.activeElement !== document.body) return;
    // A disabled endpoint stays disabled when it is verified: its counterpart is "Enable".
    (document.querySelector<HTMLElement>(`[data-kit-webhook-disable="${subscriptionId}"], [data-kit-webhook-enable="${subscriptionId}"]`) ?? heading)?.focus();
  }

  function replace(updated: WebhookSubscription) {
    if (Array.isArray(list)) list = list.map((item) => (item.id === updated.id ? updated : item));
  }

  // A challenge counts for the address it was sent to: another one, by an edit here or elsewhere, ends it.
  function dropOutdated(row: WebhookSubscription) {
    const challenge = challenges[row.id];
    if (challenge && challenge.urlChangedAt !== row.urlChangedAt) forgetChallenge(row.id);
  }

  function edited(updated: WebhookSubscription) {
    dropOutdated(updated);
    replace(updated);
  }

  async function announce(text: string) {
    status = '';
    await tick();
    status = text;
  }

  async function said(text: string) {
    await announce(text);
    onChange?.();
  }

  // ---- add and edit ----------------------------------------------------------------------------------------------

  function openCreate() {
    failure = undefined;
    status = '';
    form = { mode: 'create', url: '', description: '', all: false, selected: [], busy: false };
    formOpen = true;
  }

  function openEdit(entry: WebhookSubscription) {
    failure = undefined;
    status = '';
    form = { mode: 'edit', id: entry.id, version: entry.version, url: entry.url, description: entry.description ?? '', all: entry.allTypes, selected: [...entry.types], busy: false };
    formOpen = true;
  }

  function toggleType(key: string, checked: boolean) {
    if (!form) return;
    form.selected = checked ? [...form.selected.filter((item) => item !== key), key] : form.selected.filter((item) => item !== key);
    form.typesError = undefined;
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!form || form.busy) return;
    const current = form;
    current.urlError = current.url.trim() === '' ? ui.t('kit.error.required') : undefined;
    current.typesError = !current.all && current.selected.length === 0 ? ui.t('kit.webhooks.types_required') : undefined;
    if (current.urlError || current.typesError) return;
    current.error = undefined;
    current.busy = true;
    const body = { url: current.url.trim(), types: current.all ? [] : current.selected, allTypes: current.all, description: current.description.trim() === '' ? null : current.description.trim() };
    if (confirm) {
      current.busy = false;
      const create = current.mode === 'create';
      confirmChange({
        title: create ? ui.t('kit.webhooks.add_title') : ui.t('kit.webhooks.edit_title'),
        confirmLabel: create ? ui.t('kit.webhooks.create') : ui.t('kit.webhooks.save'),
        action: create ? confirmed('/webhooks/subscriptions', body, 'POST') : confirmed(subscriptionPath({ id: current.id! }), { ...body, version: current.version }, 'PATCH'),
        onDone: async (value) => {
          if (value === undefined) return unknownOutcome();
          if (create) {
            const answer = value as { subscription: WebhookSubscription; secret: WebhookSecretIssued };
            list = Array.isArray(list) ? [...list, answer.subscription] : [answer.subscription];
            formOpen = false;
            showSecret(answer.secret.value, true);
            await said(ui.t('kit.webhooks.created'));
          } else {
            edited(value as WebhookSubscription);
            formOpen = false;
            await said(ui.t('kit.webhooks.saved'));
          }
        },
      });
      return;
    }
    try {
      if (current.mode === 'create') {
        const answer = (await change('/webhooks/subscriptions', body, 'POST')) as { subscription: WebhookSubscription; secret: WebhookSecretIssued };
        if (Array.isArray(list)) list = [...list, answer.subscription];
        else list = [answer.subscription];
        formOpen = false;
        showSecret(answer.secret.value, true);
        await said(ui.t('kit.webhooks.created'));
      } else {
        const answer = (await change(subscriptionPath({ id: current.id! }), { ...body, version: current.version }, 'PATCH')) as WebhookSubscription;
        edited(answer);
        formOpen = false;
        await said(ui.t('kit.webhooks.saved'));
      }
    } catch (error) {
      current.error = { error };
      staleCheck(error);
    } finally {
      current.busy = false;
    }
  }

  // ---- the secret ------------------------------------------------------------------------------------------------

  function showSecret(value: string, fresh: boolean) {
    secret = { value, fresh };
    secretOpen = true;
  }

  const forgetSecret = () => {
    secret = undefined;
  };

  // ---- enable, disable, delete, rotate, end a secret, test --------------------------------------------------------

  // A row's write, sent only while the row is on the screen: its confirmation may ask for it again after a step-up.
  const rowSend = (entry: WebhookSubscription, path: string, body: unknown, method: 'POST' | 'DELETE') => (subscriptionOf(entry.id) ? send(`${subscriptionPath(entry)}${path}`, body, method) : never<unknown>());

  const setEnabled = (entry: WebhookSubscription, enabled: boolean) => rowSend(entry, `/${enabled ? 'enable' : 'disable'}`, { version: entry.version }, 'POST') as Promise<WebhookSubscription>;

  // The control that was pressed goes with the change of state: focus moves to its counterpart, once the row has changed,
  // or to the heading when that one is hidden.
  async function switched(answer: WebhookSubscription, counterpart: 'enable' | 'disable') {
    replace(answer);
    await tick();
    (offers(counterpart) ? document.querySelector<HTMLElement>(`[data-kit-webhook-${counterpart}="${answer.id}"]`) : heading)?.focus();
  }

  async function enable(entry: WebhookSubscription) {
    failure = undefined;
    try {
      const answer = await setEnabled(entry, true);
      await switched(answer, 'disable');
      // An address without a proof comes back unverified, not active.
      await said(ui.t(answer.state === 'unverified' ? 'kit.webhooks.enabled_unverified' : 'kit.webhooks.enabled_done'));
    } catch (error) {
      failure = { error };
      if (conflicted(error)) await reread(entry.id);
    }
  }

  // The dialog says why, unless somebody else disabled the endpoint: then it goes with its button, and the page says it.
  async function notDisabled(entry: WebhookSubscription, error: unknown) {
    if (!conflicted(error)) return;
    await reread(entry.id);
    if (!document.querySelector(`[data-kit-webhook-disable="${entry.id}"]`)) failure = { error };
  }

  const remove = (entry: WebhookSubscription) => rowSend(entry, '', undefined, 'DELETE');

  // The row, and the dialog that is closing in it, go together: focus moves to the heading, which stays.
  async function deleted(entry: WebhookSubscription) {
    failure = undefined;
    if (Array.isArray(list)) list = list.filter((item) => item.id !== entry.id);
    forgetChallenge(entry.id);
    await tick();
    heading?.focus();
    await said(ui.t('kit.webhooks.deleted'));
  }

  // A write on a version somebody else moved on: read the list again, so the next try starts from what is there.
  const conflicted = (error: unknown) => (error as { code?: unknown } | undefined)?.code === 'Webhooks.Conflict';
  const staleCheck = (error: unknown) => {
    if (conflicted(error)) void read(true);
  };

  async function rotate(entry: WebhookSubscription) {
    const answer = (await rowSend(entry, '/secrets', {}, 'POST')) as { secret: WebhookSecretIssued };
    return answer.secret.value;
  }

  function rotated(value: string | undefined) {
    if (value === undefined) return void unknownOutcome();
    showSecret(value, false);
    void said(ui.t('kit.webhooks.rotated'));
    void read();
  }

  // A confirmed rotation: its scope is fixed when the person asks, as for the other confirmed changes.
  function confirmRotation(entry: WebhookSubscription) {
    confirmChange({
      title: ui.t('kit.webhooks.rotate_title', { name: isolate(nameOf(entry)) }),
      description: ui.t('kit.webhooks.rotate_text'),
      confirmLabel: ui.t('kit.webhooks.rotate'),
      action: confirmed(`${subscriptionPath(entry)}/secrets`, {}, 'POST'),
      onDone: (value) => rotated((value as { secret: WebhookSecretIssued } | undefined)?.secret.value),
    });
  }

  const endSecret = (entry: WebhookSubscription, secretId: string) => rowSend(entry, `/secrets/${encodeURIComponent(secretId)}`, undefined, 'DELETE');

  // The secret's row goes with it, and its dialog with the row: focus stays in the edit dialog, on the secrets heading.
  async function secretEnded() {
    await read();
    await tick();
    document.getElementById(`${id}-secrets`)?.focus();
    await said(ui.t('kit.webhooks.secret_ended'));
  }

  async function test(entry: WebhookSubscription) {
    failure = undefined;
    try {
      await send(`${subscriptionPath(entry)}/test`, {}, 'POST');
      await said(ui.t(offers('deliveries') ? 'kit.webhooks.test_started' : 'kit.webhooks.test_started_no_log'));
      if (offers('deliveries')) void openLog(entry);
    } catch (error) {
      failure = { error };
    }
  }

  // ---- verification ----------------------------------------------------------------------------------------------

  // A host that verifies endpoints answers `verifiedAt` (null until the address is verified); an older one has none, and
  // the button never shows. The server refuses a test for an address without a proof unless it is enabled.
  const verifiable = (entry: WebhookSubscription) => entry.verifiedAt === null && entry.state !== 'unknown';
  const testable = (entry: WebhookSubscription) => !(entry.verifiedAt === null && entry.state !== 'enabled');

  function forgetChallenge(subscriptionId: string) {
    clearTimeout(polls.get(subscriptionId));
    polls.delete(subscriptionId);
    delete challenges[subscriptionId];
  }

  async function verify(entry: WebhookSubscription) {
    const previous = challenges[entry.id];
    if (previous?.phase === 'pending') return;
    failure = undefined;
    challenges[entry.id] = { deliveryId: '', urlChangedAt: entry.urlChangedAt, phase: 'pending' };
    const own = challenges[entry.id];
    try {
      const answer = (await send(`${subscriptionPath(entry)}/verify`, {}, 'POST')) as { deliveryId: string };
      if (challenges[entry.id] !== own) return;
      challenges[entry.id] = { deliveryId: answer.deliveryId, urlChangedAt: entry.urlChangedAt, phase: 'pending' };
      await said(ui.t('kit.webhooks.verify_started'));
      waitFor(entry.id, answer.deliveryId, 1);
    } catch (error) {
      // An edit of the address and a newer verification took its place.
      if (challenges[entry.id] && challenges[entry.id] !== own) return;
      // Refused (one message a minute): what the last challenge came to still holds, unless the address is verified.
      if (previous && challenges[entry.id] && !conflicted(error)) challenges[entry.id] = previous;
      else delete challenges[entry.id];
      failure = { error };
      if (conflicted(error)) await reread(entry.id);
    }
  }

  // The result of a challenge is in its delivery: read it every few seconds, for about a minute, then point to the log.
  function waitFor(subscriptionId: string, deliveryId: string, round: number) {
    if (gone) return;
    polls.set(
      subscriptionId,
      setTimeout(async () => {
        polls.delete(subscriptionId);
        let found: { delivery: WebhookDelivery } | undefined;
        let missing = false;
        try {
          found = await api?.get<{ delivery: WebhookDelivery }>(`${ui.apiBase}/webhooks/deliveries/${encodeURIComponent(deliveryId)}${webhookQuery(scope)}`);
        } catch (error) {
          // A read that failed is tried again with the next round, unless there is nothing left to read.
          missing = (error as { code?: unknown } | undefined)?.code === 'Webhooks.NotFound';
        }
        if (gone || challenges[subscriptionId]?.deliveryId !== deliveryId) return;
        if (missing) return void lost(subscriptionId, deliveryId);
        if (found?.delivery.state === 'delivered') return void verified(subscriptionId);
        if (found?.delivery.state === 'failed') return void notVerified(subscriptionId, found.delivery);
        if (round >= pollRounds) {
          const text = ui.t(offers('deliveries') ? 'kit.webhooks.verify_waiting_long' : 'kit.webhooks.verify_waiting_no_log');
          challenges[subscriptionId] = { ...challenges[subscriptionId]!, phase: 'long', text };
          return void announce(text);
        }
        waitFor(subscriptionId, deliveryId, round + 1);
      }, pollEveryMs),
    );
  }

  async function verified(subscriptionId: string) {
    forgetChallenge(subscriptionId);
    await reread(subscriptionId);
    await said(ui.t('kit.webhooks.verify_done'));
  }

  // The delivery is gone, normally with its endpoint, which somebody else deleted.
  async function lost(subscriptionId: string, deliveryId: string) {
    await reread(subscriptionId);
    if (gone || challenges[subscriptionId]?.deliveryId !== deliveryId) return;
    if (subscriptionOf(subscriptionId)) return notVerified(subscriptionId);
    forgetChallenge(subscriptionId);
    await announce(ui.t('kit.webhooks.deleted'));
  }

  // `attempted` with no attempt is a check of the host that failed before anything was sent: not the endpoint's fault.
  async function notVerified(subscriptionId: string, delivery?: WebhookDelivery) {
    const other = offers('deliveries') ? 'kit.webhooks.verify_failed_other' : 'kit.webhooks.verify_failed_no_log';
    const text = ui.t(delivery?.endReason === 'unconfirmed' ? 'kit.webhooks.verify_failed_unconfirmed' : delivery?.endReason === 'attempted' && delivery.attempts > 0 ? 'kit.webhooks.verify_failed_attempted' : other);
    const current = challenges[subscriptionId];
    if (current) challenges[subscriptionId] = { ...current, phase: 'failed', text };
    await announce(text);
  }

  // ---- the delivery log ------------------------------------------------------------------------------------------

  async function openLog(entry: WebhookSubscription) {
    log = { id: entry.id, filter: '', items: [], next: null, loading: true, note: '' };
    logOpen = true;
    await readLog();
  }

  async function readLog(more = false) {
    if (!log || !api) return;
    const at = ++logGeneration;
    const current = log;
    current.loading = true;
    current.failed = undefined;
    try {
      const query = webhookQuery(scope, { state: current.filter || undefined, after: more ? (current.next ?? undefined) : undefined });
      const page = await api.get<{ items: WebhookDelivery[]; nextAfter: string | null }>(`${ui.apiBase}${subscriptionPath({ id: current.id })}/deliveries${query}`);
      if (at !== logGeneration || log !== current) return;
      const known = new Set(more ? current.items.map((item) => item.id) : []);
      current.items = more ? [...current.items, ...page.items.filter((item) => !known.has(item.id))] : page.items;
      current.next = page.nextAfter;
    } catch (error) {
      if (at === logGeneration && log === current) current.failed = { error };
    } finally {
      if (at === logGeneration && log === current) current.loading = false;
    }
  }

  function pickFilter(value: string) {
    if (!log) return;
    log.filter = value;
    log.detail = undefined;
    void readLog();
  }

  async function showDetail(delivery: WebhookDelivery) {
    if (!log || !api) return;
    const current = log;
    const at = ++detailGeneration;
    current.detail = 'loading';
    try {
      const answer = await api.get<{ delivery: WebhookDelivery; attempts: WebhookAttempt[] }>(`${ui.apiBase}/webhooks/deliveries/${encodeURIComponent(delivery.id)}${webhookQuery(scope)}`);
      if (log === current && at === detailGeneration) current.detail = answer;
    } catch {
      if (log === current && at === detailGeneration) current.detail = 'failed';
    }
  }

  async function redeliver(delivery: WebhookDelivery) {
    if (!log) return;
    const current = log;
    current.note = '';
    current.failed = undefined;
    current.sending = delivery.id;
    const dialog = document.activeElement?.closest('dialog');
    try {
      await send(`/webhooks/deliveries/${encodeURIComponent(delivery.id)}/redeliver`, {}, 'POST');
      current.note = ui.t('kit.webhooks.redelivered');
      current.detail = undefined;
      await readLog();
    } catch (error) {
      current.failed = { error };
    } finally {
      current.sending = undefined;
    }
    // The button goes once the log shows the delivery waiting to be sent, and the focus with it.
    await tick();
    if (log === current && document.activeElement === document.body) dialog?.focus();
  }

  const stateNames = $derived<Record<WebhookDelivery['state'], string>>({
    pending: ui.t('kit.webhooks.delivery_pending'),
    leased: ui.t('kit.webhooks.delivery_leased'),
    delivered: ui.t('kit.webhooks.delivery_delivered'),
    failed: ui.t('kit.webhooks.delivery_failed'),
  });
  const filterOptions = $derived([
    { value: '', label: ui.t('kit.webhooks.filter_all') },
    { value: 'pending', label: stateNames.pending },
    { value: 'delivered', label: stateNames.delivered },
    { value: 'failed', label: stateNames.failed },
  ]);
  const endNames = $derived<Record<NonNullable<WebhookDelivery['endReason']>, string>>({
    expired: ui.t('kit.webhooks.end_expired'),
    disabled: ui.t('kit.webhooks.end_disabled'),
    urlChanged: ui.t('kit.webhooks.end_url_changed'),
    attempted: ui.t('kit.webhooks.end_attempted'),
    unreadable: ui.t('kit.webhooks.end_unreadable'),
    refused: ui.t('kit.webhooks.end_refused'),
    unconfirmed: ui.t('kit.webhooks.end_unconfirmed'),
    collapsed: ui.t('kit.webhooks.end_collapsed'),
    unknown: ui.t('kit.webhooks.end_unknown'),
  });

  function resultOf(attemptClass: WebhookAttempt['class'] | null, code: number | null): string {
    if (attemptClass === null) return ui.t('kit.webhooks.result_none');
    if (attemptClass === 'delivered') return ui.t('kit.webhooks.result_delivered', { code: code ?? '' });
    if (attemptClass === 'gone') return ui.t('kit.webhooks.result_gone');
    if (attemptClass === 'status') return ui.t('kit.webhooks.result_status', { code: code ?? '' });
    if (attemptClass === 'timeout') return ui.t('kit.webhooks.result_timeout');
    return ui.t('kit.webhooks.result_unreachable');
  }

  const canRedeliver = (delivery: WebhookDelivery) => offers('redeliver') && (delivery.state === 'delivered' || delivery.state === 'failed') && delivery.type !== 'tasselli.webhook.ping' && delivery.type !== 'tasselli.webhook.challenge' && logged?.state === 'enabled';

  // ---- recovery --------------------------------------------------------------------------------------------------

  function openRecovery(entry: WebhookSubscription) {
    recovery = { id: entry.id, period: 'day', across: false, busy: false };
    recoveryOpen = true;
  }

  async function recover(event: SubmitEvent) {
    event.preventDefault();
    if (!recovery || recovery.busy || !recovered) return;
    const current = recovery;
    const period = webhookRecoveryPeriods.find((item) => item.id === current.period) ?? webhookRecoveryPeriods[1]!;
    // Ticked before the host hid it: what the person no longer sees is not sent.
    const across = current.across && offers('recoverAcrossUrlChange');
    current.busy = true;
    current.error = undefined;
    current.result = undefined;
    try {
      const since = new Date(Date.now() - period.milliseconds).toISOString();
      const path = `${subscriptionPath(recovered)}/${across ? 'recover-across-url-change' : 'recover'}`;
      if (across && confirm) {
        current.busy = false;
        confirmChange({
          title: ui.t('kit.webhooks.recover_title', { name: isolate(nameOf(recovered)) }),
          confirmLabel: ui.t('kit.webhooks.recover_run'),
          action: confirmed(path, { since }, 'POST'),
          onDone: async (value) => {
            if (value === undefined) {
              recoveryOpen = false;
              return unknownOutcome();
            }
            if (recovery === current) current.result = value as WebhookRecovery;
            onChange?.();
          },
        });
        return;
      }
      current.result = (await (across ? change(path, { since }, 'POST') : send(path, { since }, 'POST'))) as WebhookRecovery;
      onChange?.();
    } catch (error) {
      current.error = { error };
    } finally {
      current.busy = false;
    }
  }

  // Why this endpoint is not recovered, with what to do about it when the screen offers that.
  const notRecovered = (entry: WebhookSubscription) =>
    ui.t(entry.state === 'unverified' ? (offers('verify') ? 'kit.webhooks.recover_unverified' : 'kit.webhooks.recover_not_active') : offers('enable') ? 'kit.webhooks.recover_disabled' : 'kit.webhooks.recover_not_active');

  const periodOptions = $derived(webhookRecoveryPeriods.map((item) => ({ value: item.id, label: ui.t(item.key) })));

  // ---- the table -------------------------------------------------------------------------------------------------

  // The actions that only some rows have; "Edit", the log, a new secret and "Delete" are for every row.
  const enableable = (entry: WebhookSubscription) => entry.state === 'disabled' || left(entry);
  const disableable = (entry: WebhookSubscription) => entry.state === 'enabled' || (entry.state === 'unverified' && !left(entry));
  const recoverable = (entry: WebhookSubscription) => entry.state !== 'unknown';
  // With no button left in any row the table has no column for them, header included.
  const hasRowActions = $derived(
    offers('update') || offers('deliveries') || offers('rotate') || offers('remove') ||
      subscriptions.some((row) => (offers('enable') && enableable(row)) || (offers('disable') && disableable(row)) || (offers('test') && testable(row)) || (offers('verify') && verifiable(row)) || (offers('recover') && recoverable(row))),
  );
  const actionsColumn = $derived<DataColumn[]>(hasRowActions ? [{ id: 'actions', header: '', srHeader: ui.t('kit.webhooks.column_actions'), mobile: 'line' }] : []);
  const columns = $derived<DataColumn[]>([
    { id: 'endpoint', header: ui.t('kit.webhooks.column_endpoint'), rowHeader: true, mobile: 'line' },
    { id: 'types', header: ui.t('kit.webhooks.column_types') },
    { id: 'status', header: ui.t('kit.webhooks.column_status') },
    ...actionsColumn,
  ]);
  const logColumns = $derived<DataColumn[]>([
    { id: 'type', header: ui.t('kit.webhooks.column_event'), rowHeader: true },
    { id: 'state', header: ui.t('kit.webhooks.column_state') },
    { id: 'result', header: ui.t('kit.webhooks.column_result') },
    { id: 'time', header: ui.t('kit.webhooks.column_time') },
    { id: 'actions', header: '', srHeader: ui.t('kit.webhooks.column_actions'), mobile: 'line' },
  ]);
  const attemptColumns = $derived<DataColumn[]>([
    { id: 'number', header: ui.t('kit.webhooks.column_attempt'), rowHeader: true },
    { id: 'time', header: ui.t('kit.webhooks.column_time') },
    { id: 'result', header: ui.t('kit.webhooks.column_result') },
    { id: 'duration', header: ui.t('kit.webhooks.column_duration') },
  ]);

  const typesText = (entry: WebhookSubscription) => (entry.allTypes ? ui.t('kit.webhooks.all_types') : ui.t(entry.types.length === 1 ? 'kit.webhooks.types_one' : 'kit.webhooks.types_other', { count: entry.types.length }));
  const reasonNames = $derived<Record<NonNullable<WebhookSubscription['disabledReason']>, string>>({
    person: ui.t('kit.webhooks.reason_person'),
    failing: ui.t('kit.webhooks.reason_failing'),
    gone: ui.t('kit.webhooks.reason_gone'),
    host: ui.t('kit.webhooks.reason_host'),
    rejected: ui.t('kit.webhooks.reason_rejected'),
    unknown: ui.t('kit.webhooks.reason_unknown'),
  });
  const reasonText = (entry: WebhookSubscription) => reasonNames[entry.disabledReason ?? 'person'];
  // Left unverified when the host turned verification off: it gets no events until a person enables it, without a proof.
  const left = (entry: WebhookSubscription) => entry.state === 'unverified' && entry.verifiedAt === undefined;
  const stateText = (entry: WebhookSubscription) => ui.t(entry.state === 'enabled' ? 'kit.webhooks.state_enabled' : entry.state === 'disabled' ? 'kit.webhooks.state_disabled' : entry.state === 'unverified' ? 'kit.webhooks.state_unverified' : 'kit.webhooks.state_unknown');
</script>

<div bind:this={root} class={['kit-webhooks', className]}>
  <div class="kit-webhooks__head">
    <svelte:element this={Heading} id="{id}-title" bind:this={heading} tabindex="-1" class="kit-webhooks__title">{ui.t('kit.webhooks.title')}</svelte:element>
    {#if offers('create')}<Button tone="primary" disabled={!api || list === undefined || list === 'failed'} onclick={openCreate}>{ui.t('kit.webhooks.add')}</Button>{/if}
  </div>
  <p class="kit-webhooks__text">{ui.t('kit.webhooks.intro')}</p>
  <Feedback error={errorText} code={failure ? traceOf(failure.error) : undefined} {status} />

  {#if list === 'failed'}
    <p class="kit-webhooks__text">{ui.t('kit.webhooks.failed')}</p>
    <div><Button small onclick={() => void read()}>{ui.t('kit.webhooks.retry')}</Button></div>
  {:else}
    <DataTable {columns} rows={subscriptions} key={(row) => row.id} loading={list === undefined} labelledby="{id}-title" template="minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1.4fr){hasRowActions ? ' minmax(0, 2.6fr)' : ''}">
      {#snippet cell(row, column)}
        {@const name = isolate(nameOf(row))}
        {#if column.id === 'endpoint'}
          <strong><bdi>{nameOf(row)}</bdi></strong>
          {#if row.description}<span class="kit-webhooks__meta"><bdi>{shownUrl(row.url)}</bdi></span>{/if}
        {:else if column.id === 'types'}
          {typesText(row)}
        {:else if column.id === 'status'}
          <span class={['kit-webhooks__mark', row.state !== 'enabled' && 'kit-webhooks__mark--off']}>{stateText(row)}</span>
          {#if row.state === 'disabled'}<span class="kit-webhooks__meta">{reasonText(row)}</span>{/if}
          {#if row.state === 'unverified' && !left(row)}<span class="kit-webhooks__meta">{ui.t(offers('verify') ? 'kit.webhooks.unverified_hint' : 'kit.webhooks.unverified_hint_no_verify')}</span>{/if}
          {#if verifiable(row) && challenges[row.id]?.phase === 'pending'}<span class="kit-webhooks__meta">{ui.t('kit.webhooks.verify_pending')}</span>{/if}
          {#if verifiable(row) && challenges[row.id]?.text}<span class="kit-webhooks__meta">{challenges[row.id]?.text}</span>{/if}
          {#if row.state === 'enabled' && row.failingSince}<span class="kit-webhooks__meta">{ui.t('kit.webhooks.failing_since', { date: instantText(row.failingSince) })}</span>{/if}
          {#if row.state === 'enabled' && row.pausedUntil}<span class="kit-webhooks__meta">{ui.t('kit.webhooks.paused_until', { date: instantText(row.pausedUntil) })}</span>{/if}
        {:else}
          <div class="kit-webhooks__actions">
            {#if offers('update')}
              <Button small aria-label={ui.t('kit.webhooks.edit_label', { name })} onclick={() => openEdit(row)}>{ui.t('kit.webhooks.edit')}</Button>
            {/if}
            {#if offers('disable') && disableable(row)}
              <ConfirmDialog
                title={ui.t('kit.webhooks.disable_title', { name })}
                description={ui.t(offers('enable') ? 'kit.webhooks.disable_text' : 'kit.webhooks.disable_text_no_enable')}
                confirmLabel={ui.t('kit.webhooks.disable')}
                item={row.id}
                action={() => setEnabled(row, false)}
                onDone={async (answer) => {
                  failure = undefined;
                  await switched(answer as WebhookSubscription, 'enable');
                  await said(ui.t('kit.webhooks.disabled_done'));
                }}
                onError={(error) => void notDisabled(row, error)}
              >
                {#snippet trigger(props)}
                  <Button small {...props} data-kit-webhook-disable={row.id} aria-label={ui.t('kit.webhooks.disable_label', { name })}>{ui.t('kit.webhooks.disable')}</Button>
                {/snippet}
              </ConfirmDialog>
            {:else if offers('enable') && enableable(row)}
              <Button small data-kit-webhook-enable={row.id} aria-label={ui.t('kit.webhooks.enable_label', { name })} onclick={() => void enable(row)}>{ui.t('kit.webhooks.enable')}</Button>
            {/if}
            {#if offers('test') && testable(row)}
              <Button small aria-label={ui.t('kit.webhooks.test_label', { name })} onclick={() => void test(row)}>{ui.t('kit.webhooks.test')}</Button>
            {/if}
            {#if offers('verify') && verifiable(row)}
              <Button small data-kit-webhook-verify={row.id} aria-disabled={challenges[row.id]?.phase === 'pending'} aria-label={ui.t('kit.webhooks.verify_label', { name })} onclick={() => void verify(row)}>{ui.t('kit.webhooks.verify')}</Button>
            {/if}
            {#if offers('deliveries')}
              <Button small aria-label={ui.t('kit.webhooks.log_label', { name })} onclick={() => void openLog(row)}>{ui.t('kit.webhooks.log')}</Button>
            {/if}
            {#if offers('recover') && recoverable(row)}
              <Button small aria-label={ui.t('kit.webhooks.recover_label', { name })} onclick={() => openRecovery(row)}>{ui.t('kit.webhooks.recover')}</Button>
            {/if}
            {#if offers('rotate') && confirm}
              <Button small aria-haspopup="dialog" aria-label={ui.t('kit.webhooks.rotate_label', { name })} onclick={() => confirmRotation(row)}>{ui.t('kit.webhooks.rotate')}</Button>
            {:else if offers('rotate')}
              <ConfirmDialog
                title={ui.t('kit.webhooks.rotate_title', { name })}
                description={ui.t('kit.webhooks.rotate_text')}
                confirmLabel={ui.t('kit.webhooks.rotate')}
                item={row.id}
                action={() => rotate(row)}
                onDone={(value) => rotated(value as string)}
              >
                {#snippet trigger(props)}
                  <Button small {...props} aria-label={ui.t('kit.webhooks.rotate_label', { name })}>{ui.t('kit.webhooks.rotate')}</Button>
                {/snippet}
              </ConfirmDialog>
            {/if}
            {#if offers('remove')}
              <ConfirmDialog
                title={ui.t('kit.webhooks.delete_title', { name })}
                description={ui.t('kit.webhooks.delete_text')}
                confirmLabel={ui.t('kit.webhooks.delete')}
                tone="danger"
                item={row.id}
                action={() => remove(row)}
                onDone={() => deleted(row)}
                returnFocus={() => heading}
              >
                {#snippet trigger(props)}
                  <Button small {...props} tone="danger" aria-label={ui.t('kit.webhooks.delete_label', { name })}>{ui.t('kit.webhooks.delete')}</Button>
                {/snippet}
              </ConfirmDialog>
            {/if}
          </div>
        {/if}
      {/snippet}
      {#snippet empty()}{ui.t('kit.webhooks.empty')}{/snippet}
    </DataTable>
  {/if}
</div>

{#if form || offers('create') || offers('update')}
  <Dialog bind:open={formOpen} title={editTexts ? ui.t('kit.webhooks.edit_title') : ui.t('kit.webhooks.add_title')} description={editTexts ? ui.t('kit.webhooks.edit_text') : ui.t('kit.webhooks.add_text')} onclose={() => (form = undefined)} returnFocus={() => heading}>
    {#if form}
      <form class="kit-webhooks__form" method="POST" novalidate onsubmit={submit} id="{id}-form">
        <Field label={ui.t('kit.webhooks.url')} name="{id}-url" type="url" bind:value={form.url} hint={ui.t('kit.webhooks.url_hint')} error={form.urlError} required autocomplete="off" maxlength={2048} />
        <Field label={ui.t('kit.webhooks.description')} name="{id}-description" bind:value={form.description} hint={ui.t('kit.webhooks.description_hint')} maxlength={200} />
        <fieldset class="kit-webhooks__types" aria-describedby="{id}-types-error">
          <legend>{ui.t('kit.webhooks.types_legend')}</legend>
          <label class="kit-webhooks__option">
            <input type="checkbox" checked={form.all} onchange={(event) => ((form!.all = event.currentTarget.checked), (form!.typesError = undefined))} />
            <span>{ui.t('kit.webhooks.all_types_option')}</span>
          </label>
          {#if typesFailed}<p class="kit-webhooks__meta">{ui.t('kit.webhooks.types_failed')}</p>{/if}
          {#each form.selected.filter((key) => !types.some((type) => type.key === key)) as key (key)}
            <label class="kit-webhooks__option">
              <input type="checkbox" disabled={form.all} checked={!form.all} onchange={(event) => toggleType(key, event.currentTarget.checked)} />
              <span><bdi>{key}</bdi></span>
            </label>
          {/each}
          {#each types as type (type.key)}
            <label class="kit-webhooks__option">
              <input type="checkbox" disabled={form.all} checked={form.all || form.selected.includes(type.key)} onchange={(event) => toggleType(type.key, event.currentTarget.checked)} />
              <span>
                <bdi>{labelOf(type)}</bdi>
                {#if type.deprecated}<span class="kit-webhooks__meta">{type.replacedBy ? ui.t('kit.webhooks.type_replaced', { name: type.replacedBy }) : ui.t('kit.webhooks.type_deprecated')}</span>{/if}
                <span class="kit-webhooks__meta">{type.description}</span>
              </span>
            </label>
          {/each}
          <p id="{id}-types-error" class="kit-webhooks__error" aria-live="polite">{form.typesError ?? ''}</p>
        </fieldset>
        {#if form.mode === 'edit' && editing && form.url.trim() !== editing.url}
          <p class="kit-webhooks__text">{ui.t('kit.webhooks.url_change_text')}</p>
          {#if editing.verifiedAt !== undefined}<p class="kit-webhooks__text">{ui.t('kit.webhooks.url_change_unverified')}</p>{/if}
        {/if}
        {#if form.mode === 'edit' && editing}
          <section class="kit-webhooks__secrets" aria-labelledby="{id}-secrets">
            <svelte:element this={SubHeading} id="{id}-secrets" tabindex="-1" class="kit-webhooks__subtitle">{ui.t('kit.webhooks.secrets_title')}</svelte:element>
            <p class="kit-webhooks__text">{ui.t('kit.webhooks.secrets_text')}</p>
            <ul class="kit-webhooks__list">
              {#each editing.secrets as entry, index (entry.id)}
                {@const label = ui.t('kit.webhooks.secret_name', { number: index + 1 })}
                <li>
                  <span>{label}</span>
                  <span class="kit-webhooks__meta">{ui.t('kit.webhooks.secret_created', { date: instantText(entry.createdAt) })}{entry.expiresAt ? ` ${ui.t('kit.webhooks.secret_expires', { date: instantText(entry.expiresAt) })}` : ''}</span>
                  {#if offers('expireSecret') && editing.secrets.length > 1}
                    <ConfirmDialog
                      title={ui.t('kit.webhooks.secret_end_title', { name: label })}
                      description={ui.t('kit.webhooks.secret_end_text')}
                      confirmLabel={ui.t('kit.webhooks.secret_end')}
                      tone="danger"
                      item={entry.id}
                      action={() => endSecret(editing, entry.id)}
                      onDone={secretEnded}
                    >
                      {#snippet trigger(props)}
                        <Button small {...props} aria-label={ui.t('kit.webhooks.secret_end_label', { name: label })}>{ui.t('kit.webhooks.secret_end')}</Button>
                      {/snippet}
                    </ConfirmDialog>
                  {/if}
                </li>
              {/each}
            </ul>
          </section>
        {/if}
        <Feedback error={form.error ? messageOf(form.error.error) : undefined} code={form.error ? traceOf(form.error.error) : undefined} />
      </form>
    {/if}
    {#snippet footer()}
      <Button onclick={() => (formOpen = false)}>{ui.t('kit.webhooks.cancel')}</Button>
      <Button type="submit" form="{id}-form" tone="primary" aria-disabled={form?.busy}>{editTexts ? ui.t('kit.webhooks.save') : ui.t('kit.webhooks.create')}</Button>
    {/snippet}
  </Dialog>
{/if}

{#if confirmation}
  <ConfirmDialog bind:open={confirmationOpen} title={confirmation.title} description={confirmation.description} confirmLabel={confirmation.confirmLabel} confirmable client={client as unknown as CeremonyClient | undefined} action={confirmation.action} onDone={confirmation.onDone} onError={staleCheck} returnFocus={() => heading} />
{/if}

{#if secret || offers('create') || offers('rotate')}
  <Dialog bind:open={secretOpen} title={secret?.fresh ? ui.t('kit.webhooks.secret_title') : ui.t('kit.webhooks.secret_new_title')} description={ui.t('kit.webhooks.secret_text')} dismissible={false} closeButton={false} onclose={forgetSecret} returnFocus={() => heading}>
    {#if secret}
      <CopyValue name={ui.t('kit.webhooks.secret_value')} value={secret.value} />
      <p class="kit-webhooks__text">{secret.fresh ? ui.t('kit.webhooks.secret_use') : ui.t('kit.webhooks.secret_use_rotated')}</p>
    {/if}
    {#snippet footer()}
      <Button tone="primary" onclick={() => (secretOpen = false)}>{ui.t('kit.webhooks.secret_done')}</Button>
    {/snippet}
  </Dialog>
{/if}

{#if log || offers('deliveries')}
  <Dialog bind:open={logOpen} title={ui.t('kit.webhooks.log_title', { name: logged ? isolate(nameOf(logged)) : '' })} description={ui.t('kit.webhooks.log_text')} onclose={() => ((log = undefined), logGeneration++)} returnFocus={() => heading}>
    {#if log}
      <div class="kit-webhooks__toolbar">
        <Select label={ui.t('kit.webhooks.filter')} size="small" options={filterOptions} value={log.filter} onchange={pickFilter} />
        <Button small onclick={() => void readLog()}>{ui.t('kit.webhooks.refresh')}</Button>
      </div>
      <Feedback error={log.failed ? messageOf(log.failed.error) : undefined} code={log.failed ? traceOf(log.failed.error) : undefined} status={log.note} />
      <DataTable columns={logColumns} rows={log.items} key={(row) => row.id} loading={log.loading && log.items.length === 0} label={ui.t('kit.webhooks.log_table')} template="minmax(0, 2fr) minmax(0, 1fr) minmax(0, 1.6fr) minmax(0, 1.4fr) minmax(0, 1.6fr)">
        {#snippet cell(row, column)}
          {#if column.id === 'type'}
            <bdi>{row.type}</bdi>
          {:else if column.id === 'state'}
            {stateNames[row.state]}
            {#if row.endReason}<span class="kit-webhooks__meta">{endNames[row.endReason]}</span>{/if}
          {:else if column.id === 'result'}
            {row.attempts === 0 && (row.state === 'delivered' || row.state === 'failed') ? ui.t('kit.webhooks.attempts_none') : resultOf(row.lastClass, row.lastStatusCode)}
            <span class="kit-webhooks__meta">{ui.t(row.attempts === 1 ? 'kit.webhooks.attempts_one' : 'kit.webhooks.attempts_other', { count: row.attempts })}</span>
            {#if row.nextDue && row.state !== 'delivered' && row.state !== 'failed'}<span class="kit-webhooks__meta">{ui.t('kit.webhooks.next_attempt', { date: instantText(row.nextDue) })}</span>{/if}
          {:else if column.id === 'time'}
            {instantText(row.createdAt)}
          {:else}
            <div class="kit-webhooks__actions">
              <Button small aria-label={ui.t('kit.webhooks.details_label', { date: instantText(row.createdAt) })} onclick={() => void showDetail(row)}>{ui.t('kit.webhooks.details')}</Button>
              {#if canRedeliver(row)}
                <Button small aria-disabled={log?.sending === row.id} aria-label={ui.t('kit.webhooks.redeliver_label', { date: instantText(row.createdAt) })} onclick={() => log?.sending === undefined && void redeliver(row)}>{ui.t('kit.webhooks.redeliver')}</Button>
              {/if}
            </div>
          {/if}
        {/snippet}
        {#snippet empty()}{ui.t('kit.webhooks.log_empty')}{/snippet}
      </DataTable>
      {#if log.next}<div><Button small onclick={() => void readLog(true)}>{ui.t('kit.webhooks.load_more')}</Button></div>{/if}
      {#if log.detail === 'loading'}
        <p class="kit-webhooks__text" role="status">{ui.t('kit.webhooks.details_loading')}</p>
      {:else if log.detail === 'failed'}
        <p class="kit-webhooks__text" role="status">{ui.t('kit.webhooks.details_failed')}</p>
      {:else if log.detail}
        <section aria-labelledby="{id}-attempts">
          <svelte:element this={SubHeading} id="{id}-attempts" class="kit-webhooks__subtitle">{ui.t('kit.webhooks.attempts_title')}</svelte:element>
          <p class="kit-webhooks__meta">{ui.t('kit.webhooks.message_id', { id: log.detail.delivery.messageId })}</p>
          <DataTable columns={attemptColumns} rows={log.detail.attempts} key={(row) => String(row.number)} label={ui.t('kit.webhooks.attempts_title')}>
            {#snippet cell(row, column)}
              {#if column.id === 'number'}
                {row.number}
              {:else if column.id === 'time'}
                {instantText(row.at)}
              {:else if column.id === 'result'}
                {resultOf(row.class, row.statusCode)}
                {#if row.excerpt}<span class="kit-webhooks__meta"><bdi>{row.excerpt}</bdi></span>{/if}
              {:else}
                {row.durationMilliseconds === null ? ui.t('kit.webhooks.duration_none') : ui.t('kit.webhooks.duration', { ms: row.durationMilliseconds })}
              {/if}
            {/snippet}
            {#snippet empty()}{ui.t('kit.webhooks.attempts_none')}{/snippet}
          </DataTable>
        </section>
      {/if}
    {/if}
    {#snippet footer()}
      <Button onclick={() => (logOpen = false)}>{ui.t('kit.webhooks.close')}</Button>
    {/snippet}
  </Dialog>
{/if}

{#if recovery || offers('recover')}
  <Dialog bind:open={recoveryOpen} title={ui.t('kit.webhooks.recover_title', { name: recovered ? isolate(nameOf(recovered)) : '' })} description={ui.t('kit.webhooks.recover_text')} onclose={() => (recovery = undefined)} returnFocus={() => heading}>
    {#if recovery && recovered}
      <form class="kit-webhooks__form" method="POST" onsubmit={recover} id="{id}-recover">
        {#if recovered.state !== 'enabled'}
          <p class="kit-webhooks__text">{notRecovered(recovered)}</p>
        {:else}
          <Select label={ui.t('kit.webhooks.recover_since')} options={periodOptions} value={recovery.period} onchange={(value) => recovery && (recovery.period = value)} />
          {#if offers('recoverAcrossUrlChange')}
            <label class="kit-webhooks__option">
              <input type="checkbox" checked={recovery.across} onchange={(event) => recovery && (recovery.across = event.currentTarget.checked)} />
              <span>{ui.t('kit.webhooks.recover_across')}<span class="kit-webhooks__meta">{ui.t('kit.webhooks.recover_across_hint')}</span></span>
            </label>
          {/if}
        {/if}
        <Feedback error={recovery.error ? messageOf(recovery.error.error) : undefined} code={recovery.error ? traceOf(recovery.error.error) : undefined} status={recovery.result ? ui.t('kit.webhooks.recover_result', { inserted: recovery.result.inserted, reset: recovery.result.reset, skipped: recovery.result.skipped }) + (recovery.result.hasMore ? ` ${ui.t('kit.webhooks.recover_more')}` : '') : undefined} />
      </form>
    {/if}
    {#snippet footer()}
      <Button onclick={() => (recoveryOpen = false)}>{ui.t('kit.webhooks.close')}</Button>
      {#if recovered?.state === 'enabled'}<Button type="submit" form="{id}-recover" tone="primary" aria-disabled={recovery?.busy}>{ui.t('kit.webhooks.recover_run')}</Button>{/if}
    {/snippet}
  </Dialog>
{/if}

<style>
  .kit-webhooks {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-webhooks__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-3);
  }
  .kit-webhooks__title,
  .kit-webhooks__subtitle {
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-webhooks__subtitle {
    font-size: var(--kit-font-size);
  }
  .kit-webhooks__title:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-webhooks__text {
    margin: 0;
    color: var(--kit-color-text-muted);
  }
  .kit-webhooks__meta {
    display: block;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-webhooks__mark {
    display: inline-block;
    padding: 0 var(--kit-space-2);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius-small);
    font-size: var(--kit-font-size-small);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-webhooks__mark--off {
    color: var(--kit-color-text-muted);
  }
  .kit-webhooks__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-webhooks__form {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
  }
  .kit-webhooks__types {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-2);
    margin: 0;
    padding: 0;
    border: 0;
  }
  .kit-webhooks__types legend {
    padding: 0;
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-webhooks__option {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
  }
  .kit-webhooks__option input {
    margin-block-start: 0.3em;
  }
  .kit-webhooks__error {
    margin: 0;
    color: var(--kit-color-error);
  }
  .kit-webhooks__error:empty {
    display: none;
  }
  .kit-webhooks__list {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-2);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-webhooks__list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2);
  }
  .kit-webhooks__toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--kit-space-3);
  }
</style>
