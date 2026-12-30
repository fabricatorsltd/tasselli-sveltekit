<script lang="ts">
  import './theme.css';
  import { tick } from 'svelte';
  import { getUiContext } from './context.js';
  import type { KitMessageKey } from './messages.js';
  import { addItem, edit, effectType, listOf, moveItem, newEffect, objectOf, offeredEffects, placeholders, placeText, removeItem, valueAt, wordOf, type EffectType, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Button from './Button.svelte';
  import Select from './Select.svelte';
  import WorkflowPicker from './WorkflowPicker.svelte';
  import WorkflowTexts from './WorkflowTexts.svelte';

  // What happens after a transition, or at the start, in the order it runs. Only what the host has can be added; what a
  // definition already holds stays in the page, so that it can be read and taken away. Not exported.
  let { path, atStart = false }: { path: Path; atStart?: boolean } = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  let picked = $state('');
  let box = $state<HTMLElement>();
  const effects = $derived(listOf(valueAt(form.drawing.definition, path)));
  const offered = $derived(offeredEffects(form.kind));
  const typeKeys: Readonly<Record<EffectType, KitMessageKey>> = { notify: 'kit.workflows.effect_notify', mail: 'kit.workflows.effect_mail', webhook: 'kit.workflows.effect_webhook', action: 'kit.workflows.effect_action' };
  const nameOfEffect = (value: unknown) => {
    const type = effectType(value);
    return type ? ui.t(typeKeys[type]) : ui.t('kit.workflows.effect_unknown');
  };

  const known = (options: { value: string; label: string }[], value: string) => (value && !options.some((option) => option.value === value) ? [...options, { value, label: value }] : options);
  const labelled = (type: 'person' | 'address') => form.kind.fields.filter((field) => field.type === type).map((field) => ({ value: field.key, label: form.label(field.label, field.key) }));
  const recipients = $derived([
    ...labelled('person').map((option) => ({ value: `person:${option.value}`, label: ui.t('kit.workflows.who_person', { name: option.label }) })),
    ...form.kind.roles.map((role) => ({ value: `role:${role.key}`, label: ui.t('kit.workflows.who_role', { name: form.label(role.label, role.key) }) })),
  ]);
  const recipientOf = (value: unknown) => {
    const { person, role } = objectOf(value);
    return typeof person === 'string' ? `person:${person}` : typeof role === 'string' ? `role:${role}` : JSON.stringify(value);
  };
  const values = $derived(
    placeholders(form.kind, atStart).map((key) => {
      const field = form.kind.fields.find((item) => item.key === key);
      return { value: key, label: field ? form.label(field.label, key) : ui.t(key === 'move.from' ? 'kit.workflows.placeholder_from' : 'kit.workflows.placeholder_to') };
    }),
  );

  async function add() {
    if (!picked) return;
    const index = effects.length;
    form.apply((drawing) => addItem(drawing, path, newEffect(picked as EffectType, form.kind)));
    picked = '';
    await form.focus([...path, index]);
  }

  async function remove(index: number) {
    const name = nameOfEffect(effects[index]);
    form.apply((drawing) => removeItem(drawing, path, index));
    form.say(ui.t('kit.workflows.removed', { name }));
    await tick();
    const left = box?.querySelectorAll<HTMLElement>('[data-kit-effect]') ?? [];
    (left[Math.min(index, left.length - 1)] ?? box?.querySelector<HTMLElement>('select') ?? box)?.focus();
  }

  async function move(index: number, to: number) {
    if (to < 0 || to >= effects.length) return;
    const direction = to < index ? 'up' : 'down';
    form.apply((drawing) => moveItem(drawing, path, index, to));
    form.say(ui.t('kit.workflows.moved_to', { place: to + 1, count: effects.length }));
    await tick();
    box?.querySelector<HTMLElement>(`[data-kit-${direction}="${to}"]`)?.focus();
  }

  function chooseAction(at: Path, key: string) {
    const parameters = form.kind.actions.find((action) => action.key === key)?.parameters ?? [];
    form.apply((drawing) => {
      const next = edit(edit(drawing, [...at, 'action'], key), [...at, 'parameters'], undefined);
      // A parameter with one option needs no choice.
      return parameters.reduce((current, parameter) => (parameter.options.length === 1 ? edit(current, [...at, 'parameters', parameter.key], parameter.options[0]!.key) : current), next);
    });
  }
</script>

<div bind:this={box} tabindex="-1" class="kit-flow-effects" data-kit-path={placeText(path)}>
  {#if effects.length > 0}
    <ol>
      {#each effects as value, index (index)}
        {@const at = [...path, index]}
        {@const effect = objectOf(value)}
        {@const type = effectType(value)}
        {@const name = nameOfEffect(value)}
        <li data-kit-path={placeText(at)} data-kit-effect={index} tabindex="-1" aria-label={ui.t('kit.workflows.effect_label', { number: index + 1, name })} role="group">
          <div class="kit-flow-effects__head">
            <strong>{index + 1}. {name}</strong>
            <span class="kit-flow-effects__tools">
              {#if effects.length > 1}
                <Button small data-kit-up={index} aria-disabled={index === 0 || undefined} aria-label={ui.t('kit.workflows.move_up_label', { name })} onclick={() => void move(index, index - 1)}>{ui.t('kit.workflows.move_up')}</Button>
                <Button small data-kit-down={index} aria-disabled={index === effects.length - 1 || undefined} aria-label={ui.t('kit.workflows.move_down_label', { name })} onclick={() => void move(index, index + 1)}>{ui.t('kit.workflows.move_down')}</Button>
              {/if}
              <Button small aria-label={ui.t('kit.workflows.remove_label', { name })} onclick={() => void remove(index)}>{ui.t('kit.workflows.remove')}</Button>
            </span>
          </div>
          {#if form.errorAt(at)}<p class="kit-flow-effects__error">{form.errorAt(at)}</p>{/if}
          {#if type === 'notify' || type === 'mail'}
            {@const own = [...at, type]}
            {#if type === 'notify'}
              <WorkflowPicker
                legend={ui.t('kit.workflows.recipients')}
                path={[...own, 'to']}
                chosen={listOf(valueAt(effect, ['notify', 'to'])).map(recipientOf)}
                options={recipients}
                addLabel={ui.t('kit.workflows.recipient_add')}
                max={form.limits.recipients}
                hint={ui.t('kit.workflows.recipients_hint')}
                onadd={(choice) => form.apply((drawing) => addItem(drawing, [...own, 'to'], { [choice.slice(0, choice.indexOf(':'))]: choice.slice(choice.indexOf(':') + 1) }))}
                onremove={(place) => form.apply((drawing) => removeItem(drawing, [...own, 'to'], place))}
              />
            {:else}
              {@const to = wordOf(valueAt(effect, ['mail', 'to']))}
              <div data-kit-path={placeText([...own, 'to'])}>
                <Select label={ui.t('kit.workflows.mail_to')} placeholder fill options={known(labelled('address'), to)} value={to} error={form.errorAt([...own, 'to'])} onchange={(choice) => form.apply((drawing) => edit(drawing, [...own, 'to'], choice))} />
              </div>
            {/if}
            <WorkflowTexts legend={ui.t('kit.workflows.text_title')} path={[...own, 'title']} maxlength={form.limits.titleLength} {values} />
            <WorkflowTexts legend={ui.t('kit.workflows.text_body')} path={[...own, 'text']} multiline maxlength={form.limits.textLength} hint={ui.t('kit.workflows.braces_hint', { example: '{{', other: '}}' })} {values} />
          {:else if type === 'webhook'}
            <div data-kit-path={placeText([...at, 'webhook'])}>
              <Select label={ui.t('kit.workflows.webhook_type')} placeholder fill options={known(form.kind.webhooks.map((key) => ({ value: key, label: form.webhookLabel(key) })), wordOf(effect.webhook))} value={wordOf(effect.webhook)} error={form.errorAt([...at, 'webhook'])} onchange={(choice) => form.apply((drawing) => edit(drawing, [...at, 'webhook'], choice))} />
            </div>
          {:else if type === 'action'}
            {@const action = form.kind.actions.find((item) => item.key === effect.action)}
            {@const given = objectOf(effect.parameters)}
            <div data-kit-path={placeText([...at, 'action'])}>
              <Select
                label={ui.t('kit.workflows.action')}
                placeholder
                fill
                options={known(form.kind.actions.map((item) => ({ value: item.key, label: form.describe('action', item.key, item.description) })), wordOf(effect.action))}
                value={wordOf(effect.action)}
                hint={action?.permission ? ui.t('kit.workflows.action_permission', { name: form.permissionLabel(action.permission) }) : undefined}
                error={form.errorAt([...at, 'action'])}
                onchange={(choice) => chooseAction(at, choice)}
              />
            </div>
            {#each action?.parameters ?? [] as parameter (parameter.key)}
              {@const place = [...at, 'parameters', parameter.key]}
              <div data-kit-path={placeText(place)}>
                <Select label={form.label(parameter.label, parameter.key)} placeholder fill options={known(parameter.options.map((option) => ({ value: option.key, label: form.label(option.label, option.key) })), wordOf(given[parameter.key]))} value={wordOf(given[parameter.key])} error={form.errorAt(place)} onchange={(choice) => form.apply((drawing) => edit(drawing, place, choice))} />
              </div>
            {/each}
            {#each Object.keys(given).filter((key) => !action?.parameters.some((parameter) => parameter.key === key)) as key (key)}
              {@const place = [...at, 'parameters', key]}
              <div class="kit-flow-effects__head" data-kit-path={placeText(place)}>
                <span><bdi>{key}: {String(given[key])}</bdi><span class="kit-flow-effects__error">{form.errorAt(place) ?? ''}</span></span>
                <Button small aria-label={ui.t('kit.workflows.remove_label', { name: key })} onclick={() => { form.apply((drawing) => edit(drawing, Object.keys(given).length === 1 ? [...at, 'parameters'] : place, undefined)); void form.focus(at); }}>{ui.t('kit.workflows.remove')}</Button>
              </div>
            {/each}
          {/if}
        </li>
      {/each}
    </ol>
  {/if}
  {#if effects.length >= form.limits.effects}
    <p class="kit-flow-effects__hint">{ui.t('kit.workflows.at_most', { count: form.limits.effects })}</p>
  {:else if offered.length > 0}
    <div class="kit-flow-effects__add">
      <Select label={ui.t('kit.workflows.effect_add')} hideLabel fill placeholder={ui.t('kit.workflows.effect_add')} options={offered.map((type) => ({ value: type, label: ui.t(typeKeys[type]) }))} bind:value={picked} />
      <Button aria-label={ui.t('kit.workflows.effect_add')} aria-disabled={!picked || undefined} onclick={() => void add()}>{ui.t('kit.workflows.add')}</Button>
    </div>
  {:else if effects.length === 0}
    <p class="kit-flow-effects__hint">{ui.t('kit.workflows.effects_none')}</p>
  {/if}
  {#if form.errorAt(path)}<p class="kit-flow-effects__error">{form.errorAt(path)}</p>{/if}
</div>

<style>
  .kit-flow-effects,
  .kit-flow-effects li {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    min-width: 0;
  }
  .kit-flow-effects:focus,
  .kit-flow-effects li:focus {
    outline: none;
  }
  .kit-flow-effects ol {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-4);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-flow-effects li {
    padding-block-end: var(--kit-space-4);
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
  }
  .kit-flow-effects__head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-2);
    overflow-wrap: anywhere;
  }
  .kit-flow-effects__tools {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-flow-effects__add {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
  }
  .kit-flow-effects__add :global(.kit-select) {
    flex: 1;
    min-width: 0;
  }
  .kit-flow-effects__hint,
  .kit-flow-effects__error {
    display: block;
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow-effects__error {
    color: var(--kit-color-error);
  }
</style>
