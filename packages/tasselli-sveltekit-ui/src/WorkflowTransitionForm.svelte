<script lang="ts">
  import './theme.css';
  import { tick } from 'svelte';
  import { getUiContext } from './context.js';
  import { addItem, edit, leadTo, listOf, objectOf, placeText, removeItem, removeOverride, startsAnywhere, statesOf, transitionsOf, valueAt, wordOf, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Button from './Button.svelte';
  import Select from './Select.svelte';
  import WorkflowEffects from './WorkflowEffects.svelte';
  import WorkflowKeyField from './WorkflowKeyField.svelte';
  import WorkflowPicker from './WorkflowPicker.svelte';
  import WorkflowRule from './WorkflowRule.svelte';
  import WorkflowTexts from './WorkflowTexts.svelte';

  // One transition: from where to where, who may make it or what makes it, its conditions with the message for the person
  // and who may pass them, and what happens after. Not exported.
  let { index, published, headingLevel }: { index: number; published: boolean; headingLevel: number } = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  const id = $props.id();
  const Heading = $derived(`h${Math.min(headingLevel, 6)}` as 'h5');
  const path = $derived<Path>(['transitions', index]);
  const transition = $derived(objectOf(valueAt(form.drawing.definition, path)));
  const anywhere = $derived(startsAnywhere(transition));
  const to = $derived(wordOf(transition.to));
  const states = $derived(statesOf(form.drawing.definition).filter((state) => wordOf(state.key)));
  const keys = $derived([...new Set(states.map((state) => wordOf(state.key)))]);
  const known = (options: { value: string; label: string }[], value: string) => (value && !options.some((option) => option.value === value) ? [...options, { value, label: value }] : options);
  // Nothing enters a retired state; one that is there already stays, with its problem.
  const destinations = $derived(known(keys.filter((key) => key === to || !states.some((state) => state.key === key && state.retired === true)).map((key) => ({ value: key, label: form.stateName(key) })), to));

  const people = $derived([
    { value: 'everyone:', label: ui.t('kit.workflows.who_everyone') },
    ...form.kind.fields.filter((field) => field.type === 'person').map((field) => ({ value: `person:${field.key}`, label: ui.t('kit.workflows.who_person', { name: form.label(field.label, field.key) }) })),
    ...form.kind.roles.map((role) => ({ value: `role:${role.key}`, label: ui.t('kit.workflows.who_role', { name: form.label(role.label, role.key) }) })),
    ...form.kind.permissions.map((permission) => ({ value: `permission:${permission}`, label: ui.t('kit.workflows.who_permission', { name: form.permissionLabel(permission) }) })),
  ]);
  const entryOf = (value: unknown) => {
    const entry = objectOf(value);
    if (entry.everyone === true) return 'everyone:';
    const name = (['person', 'role', 'permission'] as const).find((item) => typeof entry[item] === 'string');
    return name ? `${name}:${entry[name] as string}` : JSON.stringify(value);
  };
  function addPerson(list: Path, choice: string) {
    const at = choice.indexOf(':');
    const name = choice.slice(0, at);
    form.apply((drawing) => addItem(drawing, list, { [name]: name === 'everyone' ? true : choice.slice(at + 1) }));
  }

  const trigger = $derived(wordOf(transition.trigger));
  const triggers = $derived([{ value: '', label: ui.t('kit.workflows.trigger_none') }, ...known(form.kind.triggers.map((item) => ({ value: item.key, label: form.describe('trigger', item.key, item.description) })), trigger)]);

  const hasRules = $derived(Object.hasOwn(transition, 'when'));
  async function addRules() {
    form.apply((drawing) => edit(drawing, [...path, 'when'], { all: [{ field: '', is: '' }] }));
    await form.focus([...path, 'when', 'all', 0, 'field']);
  }

  // One that is there already stays in the page where the host does not offer it, so that it can be taken away.
  const canPass = $derived(Object.hasOwn(transition, 'override'));
  const passers = $derived<Path>([...path, 'override', 'who']);
  const passError = $derived(form.errorAt([...path, 'override']));
  let passBox = $state<HTMLElement>();
  // Where the host does not offer it, the box goes away with the check.
  async function letPass(on: boolean) {
    form.apply((drawing) => (on ? edit(drawing, [...path, 'override'], { who: [] }) : removeOverride(drawing, path)));
    await tick();
    if (!passBox) await form.focus([...path, 'when']);
  }
</script>

<WorkflowTexts legend={ui.t('kit.workflows.name')} path={[...path, 'label']} maxlength={form.limits.titleLength} hint={ui.t('kit.workflows.transition_name_hint')} />

<WorkflowPicker
  legend={ui.t('kit.workflows.from')}
  path={[...path, 'from']}
  chosen={anywhere ? [] : listOf(transition.from).map(wordOf)}
  options={anywhere ? [] : keys.filter((key) => key !== to).map((key) => ({ value: key, label: form.stateName(key) }))}
  addLabel={ui.t('kit.workflows.from_add')}
  onadd={(value) => form.apply((drawing) => addItem(drawing, [...path, 'from'], value))}
  onremove={(place) => form.apply((drawing) => removeItem(drawing, [...path, 'from'], place))}
>
  <label class="kit-flow-check">
    <input type="checkbox" checked={anywhere} onchange={(event) => form.apply((drawing) => edit(drawing, [...path, 'from'], event.currentTarget.checked ? '*' : []))} />
    <span>{ui.t('kit.workflows.from_any')}</span>
  </label>
</WorkflowPicker>
<div data-kit-path={placeText([...path, 'to'])}>
  <Select label={ui.t('kit.workflows.to')} placeholder fill options={destinations} value={to} error={form.errorAt([...path, 'to'])} onchange={(value) => form.apply((drawing) => leadTo(drawing, index, value))} />
</div>

<WorkflowPicker
  legend={ui.t('kit.workflows.who')}
  path={[...path, 'who']}
  chosen={listOf(transition.who).map(entryOf)}
  options={people}
  addLabel={ui.t('kit.workflows.who_add')}
  max={form.limits.who}
  hint={ui.t(form.kind.triggers.length > 0 ? 'kit.workflows.who_hint_trigger' : 'kit.workflows.who_hint')}
  onadd={(choice) => addPerson([...path, 'who'], choice)}
  onremove={(place) => form.apply((drawing) => removeItem(drawing, [...path, 'who'], place))}
/>
{#if form.kind.triggers.length > 0 || transition.trigger !== undefined}
  <div data-kit-path={placeText([...path, 'trigger'])}>
    <Select label={ui.t('kit.workflows.trigger')} fill options={triggers} value={trigger} hint={ui.t('kit.workflows.trigger_hint')} error={form.errorAt([...path, 'trigger'])} onchange={(value) => form.apply((drawing) => edit(drawing, [...path, 'trigger'], value || undefined))} />
  </div>
{/if}

<section aria-labelledby="{id}-when">
  <svelte:element this={Heading} id="{id}-when">{ui.t('kit.workflows.conditions')}</svelte:element>
  {#if hasRules}
    <WorkflowRule path={[...path, 'when']} root={[...path, 'when']} />
  {:else}
    <div data-kit-path={placeText([...path, 'when'])} class="kit-flow-line">
      <span class="kit-flow-check__hint">{ui.t('kit.workflows.conditions_none')}</span>
      {#if form.kind.fields.length > 0}<Button small aria-describedby="{id}-when-error" onclick={() => void addRules()}>{ui.t('kit.workflows.condition_add')}</Button>{/if}
      <p id="{id}-when-error" class="kit-flow-check__error" aria-live="polite">{form.errorAt([...path, 'when']) ?? ''}</p>
    </div>
  {/if}
  {#if hasRules || transition.message !== undefined}
    <WorkflowTexts legend={ui.t('kit.workflows.message')} path={[...path, 'message']} multiline optional maxlength={form.limits.textLength} hint={ui.t('kit.workflows.message_hint')} />
  {/if}
  {#if canPass || (hasRules && form.kind.overrides)}
    <div bind:this={passBox} data-kit-path={placeText([...path, 'override'])}>
      <label class="kit-flow-check">
        <input type="checkbox" checked={canPass} aria-describedby="{id}-pass-hint {id}-pass-error" onchange={(event) => void letPass(event.currentTarget.checked)} />
        <span>{ui.t('kit.workflows.override')}</span>
      </label>
      <p id="{id}-pass-hint" class="kit-flow-check__hint">{ui.t('kit.workflows.override_hint')}</p>
      <p id="{id}-pass-error" class="kit-flow-check__error" aria-live="polite">{passError ?? ''}</p>
    </div>
    {#if canPass}
      <WorkflowPicker
        legend={ui.t('kit.workflows.override_who')}
        path={passers}
        chosen={listOf(valueAt(form.drawing.definition, passers)).map(entryOf)}
        options={people}
        addLabel={ui.t('kit.workflows.override_who_add')}
        max={form.limits.who}
        hint={ui.t('kit.workflows.override_who_hint')}
        onadd={(choice) => addPerson(passers, choice)}
        onremove={(place) => form.apply((drawing) => removeItem(drawing, passers, place))}
      />
    {/if}
  {/if}
</section>

<section aria-labelledby="{id}-then">
  <svelte:element this={Heading} id="{id}-then">{ui.t('kit.workflows.effects')}</svelte:element>
  <WorkflowEffects path={[...path, 'then']} />
</section>
<WorkflowKeyField path={[...path, 'key']} {published} taken={(key) => transitionsOf(form.drawing.definition).some((other, at) => at !== index && other.key === key)} onrename={(key) => form.apply((drawing) => edit(drawing, [...path, 'key'], key))} />

<style>
  section {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    min-width: 0;
    padding-block-start: var(--kit-space-3);
    border-block-start: var(--kit-border-width) solid var(--kit-color-border);
  }
  h4,
  h5,
  h6 {
    margin: 0;
    font-size: var(--kit-font-size);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow-line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2) var(--kit-space-3);
  }
  .kit-flow-check {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-2);
  }
  .kit-flow-check input {
    flex: none;
    margin-block-start: 0.3em;
    accent-color: var(--kit-color-accent);
  }
  .kit-flow-check__hint,
  .kit-flow-check__error {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow-check__error {
    color: var(--kit-color-error);
  }
</style>
