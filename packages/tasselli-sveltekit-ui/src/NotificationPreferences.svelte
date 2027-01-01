<script lang="ts">
  import './theme.css';
  import { onMount, untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import { notificationErrorKey, type NotificationChannel, type NotificationClient, type NotificationPreferences, type NotificationScopeChoice, type NotificationSetting, type NotificationTypePreference } from './notifications.js';
  import Feedback from './Feedback.svelte';
  import LinkButton from './LinkButton.svelte';
  import Select from './Select.svelte';
  import type { NotificationPreferencesProps } from './props.js';

  // The person's notification settings for one scope: the scope selector (when there is more than one), each type by
  // channel (in the app on or off, by email right away, in the daily or weekly digest, or off, and push on or off where a
  // type allows it; a mandatory type is shown with its values and why it cannot change), and the digest switch, hour and
  // weekday in the person's time zone.
  // Each change is saved at once; a refused one is put back and explained.
  let { client, scope: initialScope, onScopeChange, timeZone = 'UTC', typeLabel, scopeLabel, headingLevel = 2, onChange, class: className }: NotificationPreferencesProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  // The provider's client is the presentation client, which also sends the PUT of these writes.
  const api = $derived(client ?? (ui.client as unknown as NotificationClient | undefined));

  let scope = $state<string | undefined>();
  let scopes = $state<NotificationScopeChoice[]>([]);
  let settings = $state<NotificationPreferences | 'failed' | undefined>();
  let failure = $state<{ error: unknown } | undefined>();
  let status = $state('');
  let pending = $state(0);
  // Every read and scope change counts: an answer for an older one is dropped.
  let generation = 0;
  type Digest = NotificationPreferences['digest'];
  // Digest saves go one at a time, each with the whole setting: the one the server holds (read or saved last), the
  // edit waiting for the request in flight, and whether one is in flight.
  let digestSaved: Digest | undefined;
  let digestNext: Digest | undefined;
  let digestBusy = false;

  const Heading = $derived(`h${headingLevel}` as 'h2');
  const query = () => (scope === undefined ? '' : `?scope=${encodeURIComponent(scope)}`);
  const errorText = $derived.by(() => {
    if (!failure) return '';
    const known = ui.known(failure.error);
    if (known !== undefined) return known;
    const key = notificationErrorKey(failure.error);
    return key ? ui.t(key) : ui.errorMessage(failure.error);
  });

  // The scope the product gave: a change of it reads that scope, unless it is the one the person just picked.
  let given = untrack(() => initialScope);
  $effect(() => {
    const next = initialScope;
    untrack(() => {
      if (next === given) return;
      given = next;
      if (next === scope) return;
      scope = next;
      status = '';
      void readScopes();
      void read();
    });
  });

  onMount(() => {
    scope = initialScope;
    void readScopes();
    void read();
  });

  async function readScopes() {
    if (!api) return;
    try {
      const answer = await api.get<{ scopes: NotificationScopeChoice[] }>(`${ui.apiBase}/notifications/scopes`);
      scopes = Array.isArray(answer?.scopes) ? answer.scopes : [];
    } catch {
      // No selector: the settings of the product's scope still show.
      scopes = [];
    }
  }

  async function read() {
    const at = ++generation;
    settings = undefined;
    failure = undefined;
    // An edit still waiting was for the settings read before: it is not sent with the scope of these.
    digestNext = undefined;
    digestSaved = undefined;
    if (!api) {
      settings = 'failed';
      return;
    }
    try {
      const answer = await api.get<NotificationPreferences>(`${ui.apiBase}/notifications/preferences${query()}`);
      if (at === generation) {
        settings = answer;
        digestSaved = answer.digest;
        digestNext = undefined;
      }
    } catch (error) {
      if (at !== generation) return;
      settings = 'failed';
      failure = { error };
    }
  }

  function pickScope(next: string) {
    if (next === scope) return;
    scope = next;
    status = '';
    onScopeChange?.(next);
    void read();
  }

  // Shows the change at once, saves it, and when the BFF or Tasselli refuses it takes back only that change: another
  // edit made meanwhile stays.
  async function save(path: string, body: Record<string, unknown>, apply: (current: NotificationPreferences) => NotificationPreferences, undo: (current: NotificationPreferences) => NotificationPreferences) {
    if (!api || typeof settings !== 'object') return;
    const at = generation;
    settings = apply(settings);
    failure = undefined;
    status = ui.t('kit.notifications.saving');
    pending += 1;
    try {
      await api.operation(`${path}${query()}`, body, { method: 'PUT' });
      if (at !== generation) return;
      status = ui.t('kit.notifications.saved');
      onChange?.();
    } catch (error) {
      if (at !== generation) return;
      if (typeof settings === 'object') settings = undo(settings);
      status = '';
      failure = { error };
    } finally {
      pending -= 1;
    }
  }

  function setChannel(entry: NotificationTypePreference, channel: NotificationChannel, setting: NotificationSetting) {
    const previous = entry.channels[channel];
    if (entry.mandatory || previous === undefined || previous === setting) return;
    // Sets the channel of this type from one value to another, unless a later edit already changed it.
    const move = (from: NotificationSetting, to: NotificationSetting) => (current: NotificationPreferences) => ({
      ...current,
      types: current.types.map((item) => (item.type === entry.type && item.channels[channel] === from ? { ...item, channels: { ...item.channels, [channel]: to } } : item)),
    });
    void save(`/notifications/preferences/${encodeURIComponent(entry.type)}`, { channel, setting }, move(previous, setting), move(setting, previous));
  }

  function setDigest(change: Partial<Digest>) {
    if (typeof settings !== 'object') return;
    const digest = { ...settings.digest, ...change };
    settings = { ...settings, digest };
    digestNext = digest;
    if (!digestBusy) void sendDigest();
  }

  // Sends the latest digest edit, then the one made while it ran, until none waits. The screen ends on what the server
  // holds: the last edit when its save went through, else the last setting it accepted.
  async function sendDigest() {
    if (!api) return;
    const at = generation;
    let refused: { error: unknown } | undefined;
    digestBusy = true;
    pending += 1;
    failure = undefined;
    status = ui.t('kit.notifications.saving');
    try {
      while (digestNext && at === generation) {
        const sending = digestNext;
        digestNext = undefined;
        try {
          await api.operation(`/notifications/preferences/digest${query()}`, { enabled: sending.enabled, hour: sending.hour, weekday: sending.weekday }, { method: 'PUT' });
          if (at === generation) digestSaved = sending;
          refused = undefined;
        } catch (error) {
          refused = { error };
        }
      }
    } finally {
      digestBusy = false;
      pending -= 1;
    }
    if (at !== generation) {
      // An edit of the scope read since then waited for this run to end.
      if (digestNext) void sendDigest();
      return;
    }
    if (refused) {
      if (typeof settings === 'object' && digestSaved) settings = { ...settings, digest: digestSaved };
      status = '';
      failure = refused;
    } else {
      status = ui.t('kit.notifications.saved');
      onChange?.();
    }
  }

  const nameOf = (entry: NotificationTypePreference) => typeLabel?.(entry) ?? entry.type;
  const mailNames = $derived<Record<string, string>>({
    immediate: ui.t('kit.notifications.mail_immediate'),
    daily: ui.t('kit.notifications.mail_daily'),
    weekly: ui.t('kit.notifications.mail_weekly'),
    off: ui.t('kit.notifications.mail_off'),
  });
  const mailOptions = $derived(['immediate', 'daily', 'weekly', 'off'].map((value) => ({ value, label: mailNames[value]! })));
  const withPush = $derived(typeof settings === 'object' && settings.types.some((entry) => entry.channels.push !== undefined));
  // With push a narrow screen lays each row out as a grid, which takes the meaning of a table away in some browsers: the
  // roles say it again.
  const tableRole = <Role extends string>(role: Role) => (withPush ? role : undefined);
  const scopeOptions = $derived(scopes.map((choice) => ({ value: choice.scope, label: scopeLabel?.(choice) ?? choice.label })));
  const hourOptions = Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: `${String(hour).padStart(2, '0')}:00` }));
  const weekdayOptions = $derived([
    ui.t('kit.notifications.weekday_1'),
    ui.t('kit.notifications.weekday_2'),
    ui.t('kit.notifications.weekday_3'),
    ui.t('kit.notifications.weekday_4'),
    ui.t('kit.notifications.weekday_5'),
    ui.t('kit.notifications.weekday_6'),
    ui.t('kit.notifications.weekday_7'),
  ].map((label, index) => ({ value: String(index + 1), label })));
  const zoneText = $derived(ui.t('kit.notifications.time_zone', { zone: timeZone }));
</script>

<div class={['kit-notify-prefs', className]}>
  {#if scopeOptions.length > 1}
    <Select label={ui.t('kit.notifications.scope')} options={scopeOptions} value={scope ?? ''} placeholder={scope === undefined ? true : undefined} onchange={pickScope} />
  {/if}

  <section class="kit-notify-prefs__group" aria-labelledby="{id}-types" aria-busy={settings === undefined || undefined}>
    <svelte:element this={Heading} id="{id}-types" class="kit-notify-prefs__title">{ui.t('kit.notifications.types_title')}</svelte:element>
    {#if settings === undefined}
      <p class="kit-notify-prefs__hint">{ui.t('kit.notifications.preferences_loading')}</p>
    {:else if settings === 'failed'}
      <p class="kit-notify-prefs__hint">{ui.t('kit.notifications.preferences_failed')}</p>
      <div><LinkButton onclick={() => void read()}>{ui.t('kit.notifications.retry')}</LinkButton></div>
    {:else if settings.types.length === 0}
      <p class="kit-notify-prefs__hint">{ui.t('kit.notifications.no_types')}</p>
    {:else}
      <table class={['kit-notify-prefs__table', withPush && 'kit-notify-prefs__table--push']} role={tableRole('table')}>
        <thead role={tableRole('rowgroup')}>
          <tr role={tableRole('row')}>
            <th scope="col" role={tableRole('columnheader')}>{ui.t('kit.notifications.column_type')}</th>
            <th scope="col" role={tableRole('columnheader')}>{ui.t('kit.notifications.column_in_app')}</th>
            <th scope="col" role={tableRole('columnheader')}>{ui.t('kit.notifications.column_mail')}</th>
            {#if withPush}<th scope="col" role="columnheader">{ui.t('kit.notifications.column_push')}</th>{/if}
          </tr>
        </thead>
        <tbody role={tableRole('rowgroup')}>
          {#each settings.types as entry (entry.type)}
            {@const name = nameOf(entry)}
            <tr role={tableRole('row')}>
              <th scope="row" role={tableRole('rowheader')} class="kit-notify-prefs__type">
                <span>{name}</span>
                {#if entry.mandatory}<span class="kit-notify-prefs__hint">{ui.t('kit.notifications.mandatory')}</span>{/if}
              </th>
              {#if entry.mandatory}
                <td role={tableRole('cell')}>{entry.channels.inApp === 'off' ? ui.t('kit.notifications.in_app_off') : ui.t('kit.notifications.in_app_on')}</td>
                <td role={tableRole('cell')}>{mailNames[entry.channels.mail] ?? entry.channels.mail}</td>
                {#if withPush}<td role="cell">{entry.channels.push && ui.t(entry.channels.push === 'off' ? 'kit.notifications.push_off' : 'kit.notifications.push_on')}</td>{/if}
              {:else}
                <td role={tableRole('cell')}>
                  <input
                    type="checkbox"
                    role="switch"
                    class="kit-notify-prefs__switch"
                    checked={entry.channels.inApp !== 'off'}
                    aria-label={ui.t('kit.notifications.in_app_label', { type: name })}
                    onchange={(event) => setChannel(entry, 'inApp', event.currentTarget.checked ? 'on' : 'off')}
                  />
                </td>
                <td role={tableRole('cell')}>
                  <Select label={ui.t('kit.notifications.mail_label', { type: name })} hideLabel size="small" options={mailOptions} value={entry.channels.mail} onchange={(value) => setChannel(entry, 'mail', value as NotificationSetting)} />
                </td>
                {#if withPush}
                  <td role="cell">
                    {#if entry.channels.push}
                      <input
                        type="checkbox"
                        role="switch"
                        class="kit-notify-prefs__switch"
                        checked={entry.channels.push !== 'off'}
                        aria-label={ui.t('kit.notifications.push_label', { type: name })}
                        onchange={(event) => setChannel(entry, 'push', event.currentTarget.checked ? 'on' : 'off')}
                      />
                    {/if}
                  </td>
                {/if}
              {/if}
            </tr>
          {/each}
        </tbody>
      </table>
    {/if}
  </section>

  {#if typeof settings === 'object'}
    {@const digest = settings.digest}
    <section class="kit-notify-prefs__group" aria-labelledby="{id}-digest">
      <svelte:element this={Heading} id="{id}-digest" class="kit-notify-prefs__title">{ui.t('kit.notifications.digest_title')}</svelte:element>
      <label class="kit-notify-prefs__toggle">
        <span class="kit-notify-prefs__toggle-text"><strong id="{id}-digest-name">{ui.t('kit.notifications.digest_enabled')}</strong><span id="{id}-digest-hint" class="kit-notify-prefs__hint">{ui.t('kit.notifications.digest_enabled_text')}</span></span>
        <input type="checkbox" role="switch" class="kit-notify-prefs__switch" checked={digest.enabled} aria-labelledby="{id}-digest-name" aria-describedby="{id}-digest-hint" onchange={(event) => setDigest({ enabled: event.currentTarget.checked })} />
      </label>
      <div class="kit-notify-prefs__when">
        <Select label={ui.t('kit.notifications.digest_hour')} options={hourOptions} value={String(digest.hour)} hint={zoneText} onchange={(value) => setDigest({ hour: Number(value) })} />
        <Select label={ui.t('kit.notifications.digest_weekday')} options={weekdayOptions} value={String(digest.weekday)} onchange={(value) => setDigest({ weekday: Number(value) })} />
      </div>
    </section>
  {/if}

  <Feedback error={errorText || undefined} status={pending > 0 ? ui.t('kit.notifications.saving') : status || undefined} />
</div>

<style>
  .kit-notify-prefs {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-5);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-notify-prefs__group {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-notify-prefs__title {
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-notify-prefs__hint {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
    font-weight: normal;
  }
  .kit-notify-prefs__table {
    align-self: stretch;
    border-collapse: collapse;
  }
  .kit-notify-prefs__table th,
  .kit-notify-prefs__table td {
    padding: var(--kit-space-2) var(--kit-space-3);
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
    text-align: start;
    vertical-align: middle;
  }
  .kit-notify-prefs__table thead th {
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-notify-prefs__type {
    font-weight: normal;
    overflow-wrap: anywhere;
  }
  .kit-notify-prefs__type > span {
    display: block;
  }
  .kit-notify-prefs__toggle {
    display: flex;
    flex-direction: row-reverse;
    align-items: flex-start;
    align-self: stretch;
    justify-content: space-between;
    gap: var(--kit-space-3);
    cursor: pointer;
  }
  .kit-notify-prefs__toggle-text {
    display: flex;
    flex: 1;
    flex-direction: column;
  }
  .kit-notify-prefs__switch {
    flex: none;
    inline-size: 1.25rem;
    block-size: 1.25rem;
    margin: 0.15rem 0 0;
    accent-color: var(--kit-color-accent);
  }
  .kit-notify-prefs__switch:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-notify-prefs__when {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-4);
  }
  /* A narrow screen keeps the table (its headers name each cell) and lets the type names wrap. */
  @media (max-width: 30rem) {
    .kit-notify-prefs__table th,
    .kit-notify-prefs__table td {
      padding-inline: var(--kit-space-1);
    }
    /* With a third channel the name takes a line of its own, or the email choice would have no room. */
    .kit-notify-prefs__table--push,
    .kit-notify-prefs__table--push thead,
    .kit-notify-prefs__table--push tbody {
      display: block;
    }
    .kit-notify-prefs__table--push tr {
      display: grid;
      grid-template-columns: 4.75rem minmax(0, 1fr) 4.75rem;
      align-items: center;
      padding-block: var(--kit-space-2);
      border-block-end: var(--kit-border-width) solid var(--kit-color-border);
    }
    .kit-notify-prefs__table--push th,
    .kit-notify-prefs__table--push td {
      padding-block: var(--kit-space-1);
      border: 0;
    }
    .kit-notify-prefs__table--push th:first-child {
      grid-column: 1 / -1;
    }
    .kit-notify-prefs__table--push td {
      font-size: var(--kit-font-size-small);
    }
  }
</style>
