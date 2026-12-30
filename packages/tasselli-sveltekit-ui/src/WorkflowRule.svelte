<script lang="ts">
  import './theme.css';
  import { tick } from 'svelte';
  import { getUiContext } from './context.js';
  import type { KitMessageKey } from './messages.js';
  import { addItem, chooseField, chooseGroup, chooseOperator, countConditions, edit, listOf, objectOf, placeText, readDuration, removeItem, removeRule, valueAt, valueForm, wordOf, writeDuration, type DurationUnit, type Path } from '@tasselli/ui-core/workflow-definition';
  import { getWorkflowForm } from './workflow-form.js';
  import Button from './Button.svelte';
  import Field from './Field.svelte';
  import Select from './Select.svelte';
  import WorkflowInput from './WorkflowInput.svelte';
  import WorkflowPicker from './WorkflowPicker.svelte';
  import Rule from './WorkflowRule.svelte';

  // The conditions of a transition: a group of `all` or `any`, with conditions and groups in it. A condition is a field, an
  // operator the host gives for it, and the value in the control that fits the two. Not exported.
  let { path, root, level = 1 }: { path: Path; root: Path; level?: number } = $props();

  const ui = getUiContext();
  const form = getWorkflowForm();
  let box = $state<HTMLElement>();
  const rule = $derived(objectOf(valueAt(form.drawing.definition, path)));
  const mode = $derived(Object.hasOwn(rule, 'all') ? 'all' : Object.hasOwn(rule, 'any') ? 'any' : undefined);
  const items = $derived(mode ? listOf(rule[mode]) : []);
  const isFull = $derived(countConditions(valueAt(form.drawing.definition, root)) >= form.limits.conditions);

  const field = $derived(form.kind.fields.find((item) => item.key === rule.field));
  const operator = $derived(wordOf(rule.is));
  const input = $derived(valueForm(field, operator));

  const operatorKeys: Readonly<Record<string, KitMessageKey>> = {
    empty: 'kit.workflows.op_empty',
    'not-empty': 'kit.workflows.op_not_empty',
    equal: 'kit.workflows.op_equal',
    'not-equal': 'kit.workflows.op_not_equal',
    contains: 'kit.workflows.op_contains',
    'starts-with': 'kit.workflows.op_starts_with',
    less: 'kit.workflows.op_less',
    'at-most': 'kit.workflows.op_at_most',
    more: 'kit.workflows.op_more',
    'at-least': 'kit.workflows.op_at_least',
    yes: 'kit.workflows.op_yes',
    no: 'kit.workflows.op_no',
    before: 'kit.workflows.op_before',
    after: 'kit.workflows.op_after',
    on: 'kit.workflows.op_on',
    'older-than': 'kit.workflows.op_older_than',
    within: 'kit.workflows.op_within',
    'one-of': 'kit.workflows.op_one_of',
    'any-of': 'kit.workflows.op_any_of',
    'all-of': 'kit.workflows.op_all_of',
    'none-of': 'kit.workflows.op_none_of',
    actor: 'kit.workflows.op_actor',
    'not-actor': 'kit.workflows.op_not_actor',
  };
  const operatorName = (name: string) => (Object.hasOwn(operatorKeys, name) ? ui.t(operatorKeys[name]!) : name);
  // Operators that sound as if an empty value passed.
  const negative = new Set(['none-of', 'not-equal', 'not-actor']);

  const known = (options: { value: string; label: string }[], value: string) => (value && !options.some((option) => option.value === value) ? [...options, { value, label: value }] : options);
  const fieldOptions = $derived(known(form.kind.fields.map((item) => ({ value: item.key, label: form.label(item.label, item.key) })), wordOf(rule.field)));
  const operatorOptions = $derived(known((field?.operators ?? []).map((name) => ({ value: name, label: operatorName(name) })), operator));

  const units: readonly { value: DurationUnit; key: KitMessageKey }[] = [
    { value: 'M', key: 'kit.workflows.unit_minutes' },
    { value: 'H', key: 'kit.workflows.unit_hours' },
    { value: 'D', key: 'kit.workflows.unit_days' },
    { value: 'W', key: 'kit.workflows.unit_weeks' },
  ];
  const duration = $derived(readDuration(rule.value));
  // The unit while there is no amount: an emptied field keeps it.
  let unit = $state<DurationUnit>('D');
  const shownUnit = $derived(duration?.unit ?? unit);

  const setValue = (value: unknown) => form.apply((drawing) => edit(drawing, [...path, 'value'], value));
  const number = (text: string) => (text.trim() === '' || !Number.isFinite(Number(text)) ? undefined : Number(text));

  // An instant is stored with its offset and shown in the time of the browser.
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  const localTime = $derived.by(() => {
    const at = new Date(wordOf(rule.value));
    return Number.isNaN(at.getTime()) ? '' : `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}`;
  });
  function setInstant(text: string) {
    const at = new Date(text);
    setValue(Number.isNaN(at.getTime()) ? undefined : at.toISOString().replace('.000Z', 'Z'));
  }

  async function add(value: unknown, isGroup: boolean) {
    const list: Path = [...path, mode!];
    const index = items.length;
    form.apply((drawing) => addItem(drawing, list, value));
    await form.focus(isGroup ? [...list, index, 'all', 0, 'field'] : [...list, index, 'field']);
  }

  // Focus goes to what is left of the group, or to the button that starts the conditions again.
  async function remove() {
    const holder = box?.parentElement?.closest<HTMLElement>('[data-kit-rules]');
    form.apply((drawing) => removeRule(drawing, path));
    form.say(ui.t('kit.workflows.condition_removed'));
    await tick();
    if (holder?.isConnected) holder.querySelector<HTMLElement>('[data-kit-add]')?.focus();
    else await form.focus(root);
  }
</script>

<div bind:this={box} class={['kit-flow-rule', mode && 'kit-flow-rule--group', level > 1 && mode && 'kit-flow-rule--nested']} data-kit-path={placeText(path)} role={mode ? 'group' : undefined} aria-label={mode ? ui.t(mode === 'all' ? 'kit.workflows.group_all' : 'kit.workflows.group_any') : undefined} data-kit-rules={mode ? '' : undefined}>
  {#if mode}
    <div class="kit-flow-rule__line">
      <Select
        label={ui.t('kit.workflows.group')}
        hideLabel
        options={[{ value: 'all', label: ui.t('kit.workflows.group_all') }, { value: 'any', label: ui.t('kit.workflows.group_any') }]}
        value={mode}
        onchange={(value) => form.apply((drawing) => chooseGroup(drawing, path, value as 'all' | 'any'))}
      />
      <Button small aria-label={ui.t(level === 1 ? 'kit.workflows.conditions_remove' : 'kit.workflows.group_remove')} onclick={() => void remove()}>{ui.t('kit.workflows.remove')}</Button>
    </div>
    <ul>
      {#each items as _, index (index)}<li><Rule path={[...path, mode, index]} {root} level={level + 1} /></li>{/each}
    </ul>
    {#if isFull}
      <p class="kit-flow-rule__hint">{ui.t('kit.workflows.at_most', { count: form.limits.conditions })}</p>
    {:else}
      <div class="kit-flow-rule__line">
        <Button small data-kit-add onclick={() => void add({ field: '', is: '' }, false)}>{ui.t('kit.workflows.condition_add')}</Button>
        {#if level < form.limits.levels}<Button small onclick={() => void add({ all: [{ field: '', is: '' }] }, true)}>{ui.t('kit.workflows.group_add')}</Button>{/if}
      </div>
    {/if}
  {:else}
    <div class="kit-flow-rule__condition">
      <div data-kit-path={placeText([...path, 'field'])}>
        <Select
          label={ui.t('kit.workflows.condition_field')}
          placeholder
          fill
          options={fieldOptions}
          value={wordOf(rule.field)}
          error={form.errorAt([...path, 'field'])}
          onchange={(value) => {
            const next = form.kind.fields.find((item) => item.key === value);
            if (next) form.apply((drawing) => chooseField(drawing, path, next, form.kind.fields));
          }}
        />
      </div>
      <div data-kit-path={placeText([...path, 'is'])}>
        <Select label={ui.t('kit.workflows.condition_operator')} placeholder fill options={operatorOptions} value={operator} error={form.errorAt([...path, 'is'])} onchange={(value) => form.apply((drawing) => chooseOperator(drawing, path, value, field))} />
      </div>
      {#if input !== 'none' || rule.value !== undefined}
        {@const error = form.errorAt([...path, 'value'])}
        <div class={input === 'options' ? 'kit-flow-rule__wide' : undefined} data-kit-path={input === 'options' ? undefined : placeText([...path, 'value'])}>
          {#if input === 'text'}
            <Field label={ui.t('kit.workflows.condition_value')} name="value" value={wordOf(rule.value)} maxlength={form.limits.textLength} {error} autocomplete="off" oninput={(event) => setValue(event.currentTarget.value === '' ? undefined : event.currentTarget.value)} />
          {:else if input === 'number'}
            <WorkflowInput label={ui.t('kit.workflows.condition_value')} type="number" step="any" value={typeof rule.value === 'number' ? String(rule.value) : ''} {error} oninput={(text) => setValue(number(text))} />
          {:else if input === 'date'}
            <WorkflowInput label={ui.t('kit.workflows.condition_value')} type="date" value={wordOf(rule.value)} {error} oninput={(text) => setValue(text || undefined)} />
          {:else if input === 'days'}
            <WorkflowInput label={ui.t('kit.workflows.unit_days')} type="number" min={0} step="1" value={typeof rule.value === 'number' ? String(rule.value) : ''} {error} oninput={(text) => setValue(number(text))} />
          {:else if input === 'instant'}
            <WorkflowInput label={ui.t('kit.workflows.condition_value')} type="datetime-local" value={localTime} hint={ui.t('kit.workflows.own_time')} {error} oninput={setInstant} />
          {:else if input === 'duration'}
            <div class="kit-flow-rule__duration">
              <WorkflowInput label={ui.t('kit.workflows.condition_amount')} type="number" min={0} step="1" value={duration ? String(duration.amount) : ''} {error} oninput={(text) => { const amount = number(text); unit = shownUnit; setValue(amount === undefined || amount < 0 || !Number.isInteger(amount) ? undefined : writeDuration(amount, shownUnit)); }} />
              <Select label={ui.t('kit.workflows.condition_unit')} fill options={units.map((item) => ({ value: item.value, label: ui.t(item.key) }))} value={shownUnit} onchange={(value) => { unit = value as DurationUnit; if (duration) setValue(writeDuration(duration.amount, unit)); }} />
            </div>
          {:else if input === 'options'}
            <WorkflowPicker
              legend={ui.t('kit.workflows.condition_value')}
              path={[...path, 'value']}
              chosen={listOf(rule.value).map(wordOf)}
              options={(field?.options ?? []).map((option) => ({ value: option.key, label: form.label(option.label, option.key) }))}
              addLabel={ui.t('kit.workflows.option_add')}
              max={form.limits.options}
              onadd={(value) => form.apply((drawing) => (Array.isArray(rule.value) ? addItem(drawing, [...path, 'value'], value) : edit(drawing, [...path, 'value'], [value])))}
              onremove={(index) => form.apply((drawing) => removeItem(drawing, [...path, 'value'], index))}
            />
          {:else}
            <!-- A value of a field or an operator the application no longer has: shown, not edited. -->
            <p class="kit-flow-rule__hint">{ui.t('kit.workflows.condition_value')}: <code>{JSON.stringify(rule.value) ?? ''}</code></p>
            <p class="kit-flow-rule__error">{error ?? ''}</p>
          {/if}
        </div>
      {/if}
      <div class="kit-flow-rule__remove"><Button small aria-label={ui.t('kit.workflows.condition_remove')} onclick={() => void remove()}>{ui.t('kit.workflows.remove')}</Button></div>
    </div>
    {#if negative.has(operator)}<p class="kit-flow-rule__hint">{ui.t('kit.workflows.empty_fails')}</p>{/if}
  {/if}
  {#if form.errorAt(path)}<p class="kit-flow-rule__error">{form.errorAt(path)}</p>{/if}
</div>

<style>
  .kit-flow-rule {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-2);
    min-width: 0;
  }
  .kit-flow-rule--nested {
    padding-inline-start: var(--kit-space-3);
    border-inline-start: 0.1875rem solid var(--kit-color-border-control);
  }
  ul {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  li {
    min-width: 0;
  }
  .kit-flow-rule__line {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2);
  }
  .kit-flow-rule__condition {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(10rem, 100%), 1fr));
    gap: var(--kit-space-2) var(--kit-space-3);
    align-items: start;
    padding-block-end: var(--kit-space-3);
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
  }
  .kit-flow-rule__condition > * {
    min-width: 0;
  }
  .kit-flow-rule__wide,
  .kit-flow-rule__remove {
    grid-column: 1 / -1;
  }
  .kit-flow-rule__duration {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    gap: var(--kit-space-2);
  }
  .kit-flow-rule__hint,
  .kit-flow-rule__error {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
    overflow-wrap: anywhere;
  }
  .kit-flow-rule__error {
    color: var(--kit-color-error);
  }
</style>
