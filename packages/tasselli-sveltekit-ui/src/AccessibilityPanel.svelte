<script lang="ts">
  import './theme.css';
  import { onDestroy, onMount } from 'svelte';
  import {
    accessibilityDefaults,
    accessibilityPresets,
    activeAccessibilityPresets,
    applyAccessibilityPreset,
    createAccessibilityStorage,
    effectiveAccessibility,
    removeAccessibilityPreset,
    sameAccessibility,
    updateAccessibility,
    type AccessibilityOverrides,
    type AccessibilityPreferenceKey,
    type AccessibilityPresetId,
    type EffectiveAccessibility,
  } from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';
  import { getUiContext } from './context.js';
  import { AccessibilityEditor, type PreferencesSnapshot } from './preferences.js';
  import Button from './Button.svelte';
  import Choice from './Choice.svelte';
  import LinkButton from './LinkButton.svelte';
  import type { AccessibilityPanelProps } from './accessibility-props.js';

  // Edits the accessibility preferences: presets, text, colors, highlights, motion and keyboard. Every change applies
  // at once (through the applier) and is kept on the device, or saved to the person's account after a short wait.
  // The saving, the conflicts and the choice between a device and an account that disagree are `AccessibilityEditor`'s.
  let { account, owner, applier, storage, initial, delay, onChange, onUnauthenticated, headingLevel = 2, class: className }: AccessibilityPanelProps = $props();

  const ui = getUiContext();
  const id = $props.id();

  const empty: PreferencesSnapshot = {
    overrides: {},
    mode: 'device',
    record: undefined,
    conflict: undefined,
    pending: false,
    available: true,
    busy: false,
    loaded: false,
    deviceFailed: false,
    retryAt: undefined,
  };
  let snapshot = $state<PreferencesSnapshot>(empty);
  let editor: AccessibilityEditor | undefined;
  let note = $state('');
  let undo = $state<AccessibilityOverrides | undefined>();

  // What the server rendered shows until the editor has answered, so the first paint is already right.
  const overrides = $derived(snapshot.loaded ? snapshot.overrides : (initial ?? {}));
  const effective = $derived(effectiveAccessibility(overrides));
  const active = $derived(activeAccessibilityPresets(overrides));
  const Heading = $derived(`h${headingLevel}` as 'h2');
  const signedIn = $derived(!!account && !!owner);

  onMount(() => {
    let kept = storage;
    if (!kept) {
      try {
        kept = createAccessibilityStorage(localStorage);
      } catch {
        // A browser that blocks storage: the preferences still apply, they just are not kept.
      }
    }
    editor = new AccessibilityEditor({
      account,
      owner,
      applier,
      storage: kept,
      initial,
      delay,
      onChange: (next) => {
        snapshot = next;
        onChange?.(next.overrides);
      },
      onUnauthenticated,
    });
    void editor.start();
  });

  onDestroy(() => editor?.dispose());

  // The panel follows the editor: once the account says the session ended the editor is on the device, whatever the props say.
  const onAccount = $derived(signedIn && snapshot.mode !== 'device');
  const status = $derived.by(() => {
    if (note) return note;
    if (snapshot.conflict) return ui.t('kit.a11y.conflict');
    if (snapshot.mode === 'mismatch') return ui.t('kit.a11y.mismatch');
    if (!snapshot.loaded) return '';
    if (snapshot.mode === 'device') return snapshot.deviceFailed ? ui.t('kit.a11y.status_device_failed') : ui.t('kit.a11y.status_device_saved');
    if (snapshot.mode === 'session-only') return ui.t('kit.a11y.status_session_only');
    if (!snapshot.available) return ui.t('kit.a11y.status_unavailable');
    return snapshot.pending || !snapshot.record ? ui.t('kit.a11y.status_account_pending') : ui.t('kit.a11y.status_account_saved');
  });

  function edit(next: AccessibilityOverrides) {
    note = '';
    editor?.edit(next);
  }

  function set<K extends AccessibilityPreferenceKey>(key: K, value: EffectiveAccessibility[K]) {
    undo = undefined;
    edit(updateAccessibility(overrides, key, accessibilityDefaults[key] === value ? undefined : value));
  }

  // A change the person may take back: presets and the reset.
  function changeWithUndo(next: AccessibilityOverrides, text: string) {
    const previous = overrides;
    if (sameAccessibility(previous, next)) {
      // Nothing changed (a preset whose values another needs): the person still hears why.
      note = text;
      return;
    }
    edit(next);
    undo = previous;
    note = text;
  }

  function preset(presetId: AccessibilityPresetId, on: boolean): boolean {
    const next = on ? applyAccessibilityPreset(overrides, presetId) : removeAccessibilityPreset(overrides, presetId);
    const actual = activeAccessibilityPresets(next).includes(presetId);
    changeWithUndo(next, on ? ui.t('kit.a11y.preset_applied') : actual ? ui.t('kit.a11y.preset_kept') : ui.t('kit.a11y.preset_removed'));
    return actual;
  }

  function restore() {
    if (!undo) return;
    const previous = undo;
    undo = undefined;
    edit(previous);
    note = ui.t('kit.a11y.undone');
  }

  function copyToDevice() {
    const kept = editor?.copyToDevice() ?? false;
    note = kept ? ui.t('kit.a11y.copied_device') : ui.t('kit.a11y.status_device_failed');
  }

  const presetCopy = $derived<Record<AccessibilityPresetId, [string, string]>>({
    'larger-text': [ui.t('kit.a11y.preset_larger_text'), ui.t('kit.a11y.preset_larger_text_text')],
    'reduced-motion': [ui.t('kit.a11y.preset_reduced_motion'), ui.t('kit.a11y.preset_reduced_motion_text')],
    focus: [ui.t('kit.a11y.preset_focus'), ui.t('kit.a11y.preset_focus_text')],
    'easier-reading': [ui.t('kit.a11y.preset_easier_reading'), ui.t('kit.a11y.preset_easier_reading_text')],
  });
  const normal = $derived(ui.t('kit.a11y.option_normal'));
  const choices = $derived({
    textScale: [100, 125, 150, 175, 200].map((value) => ({ value: String(value), label: ui.t('kit.a11y.percent', { value }) })),
    lineSpacing: [
      { value: 'default', label: normal },
      { value: 'wide', label: ui.t('kit.a11y.spacing_wide') },
      { value: 'wider', label: ui.t('kit.a11y.spacing_wider') },
    ],
    spacing: [
      { value: 'default', label: normal },
      { value: 'wide', label: ui.t('kit.a11y.spacing_wide') },
    ],
    fontWeight: [
      { value: 'default', label: normal },
      { value: 'bold', label: ui.t('kit.a11y.weight_bold') },
    ],
    textAlign: [
      { value: 'default', label: ui.t('kit.a11y.align_page') },
      { value: 'start', label: ui.t('kit.a11y.align_start') },
    ],
    fontFamily: [
      { value: 'default', label: ui.t('kit.a11y.font_default') },
      { value: 'high-legibility', label: ui.t('kit.a11y.font_high_legibility') },
      { value: 'dyslexia-oriented', label: ui.t('kit.a11y.font_dyslexia') },
    ],
    cursorSize: [
      { value: 'default', label: normal },
      { value: 'large', label: ui.t('kit.a11y.cursor_large') },
    ],
    colorScheme: [
      { value: 'system', label: ui.t('kit.a11y.option_system') },
      { value: 'light', label: ui.t('kit.a11y.theme_light') },
      { value: 'dark', label: ui.t('kit.a11y.theme_dark') },
    ],
    contrast: [
      { value: 'system', label: ui.t('kit.a11y.option_system') },
      { value: 'standard', label: ui.t('kit.a11y.contrast_standard') },
      { value: 'high', label: ui.t('kit.a11y.contrast_high') },
    ],
    saturation: [
      { value: 'default', label: normal },
      { value: 'low', label: ui.t('kit.a11y.saturation_low') },
      { value: 'high', label: ui.t('kit.a11y.saturation_high') },
      { value: 'monochrome', label: ui.t('kit.a11y.saturation_monochrome') },
    ],
    motion: [
      { value: 'system', label: ui.t('kit.a11y.option_system') },
      { value: 'reduced', label: ui.t('kit.a11y.motion_reduced') },
      { value: 'none', label: ui.t('kit.a11y.option_none') },
    ],
    readingGuide: [
      { value: 'none', label: ui.t('kit.a11y.option_none') },
      { value: 'line', label: ui.t('kit.a11y.guide_line') },
      { value: 'mask', label: ui.t('kit.a11y.guide_mask') },
    ],
  });
  const highlights = $derived<Array<['underlineLinks' | 'emphasizeFocus' | 'highlightHeadings' | 'highlightControls', string, string]>>([
    ['underlineLinks', ui.t('kit.a11y.underline_links'), ui.t('kit.a11y.underline_links_text')],
    ['emphasizeFocus', ui.t('kit.a11y.emphasize_focus'), ui.t('kit.a11y.emphasize_focus_text')],
    ['highlightHeadings', ui.t('kit.a11y.highlight_headings'), ui.t('kit.a11y.highlight_headings_text')],
    ['highlightControls', ui.t('kit.a11y.highlight_controls'), ui.t('kit.a11y.highlight_controls_text')],
  ]);

  // A Choice row whose value comes from the preferences and whose change goes through `set`.
  type Row = { key: AccessibilityPreferenceKey; legend: string; options: ReadonlyArray<{ value: string; label: string }>; hint?: string };
  const textRows = $derived<Row[]>([
    { key: 'textScale', legend: ui.t('kit.a11y.text_size'), options: choices.textScale },
    { key: 'lineSpacing', legend: ui.t('kit.a11y.line_spacing'), options: choices.lineSpacing },
    { key: 'letterSpacing', legend: ui.t('kit.a11y.letter_spacing'), options: choices.spacing },
    { key: 'wordSpacing', legend: ui.t('kit.a11y.word_spacing'), options: choices.spacing },
    { key: 'fontWeight', legend: ui.t('kit.a11y.font_weight'), options: choices.fontWeight },
    { key: 'textAlign', legend: ui.t('kit.a11y.text_align'), options: choices.textAlign },
    { key: 'fontFamily', legend: ui.t('kit.a11y.font'), options: choices.fontFamily },
  ]);
  const colorRows = $derived<Row[]>([
    { key: 'colorScheme', legend: ui.t('kit.a11y.theme'), options: choices.colorScheme, hint: ui.t('kit.a11y.system_hint') },
    { key: 'contrast', legend: ui.t('kit.a11y.contrast'), options: choices.contrast, hint: ui.t('kit.a11y.system_hint') },
    { key: 'saturation', legend: ui.t('kit.a11y.saturation'), options: choices.saturation },
  ]);
  const motionRows = $derived<Row[]>([
    { key: 'motion', legend: ui.t('kit.a11y.animations'), options: choices.motion, hint: ui.t('kit.a11y.system_hint') },
    { key: 'readingGuide', legend: ui.t('kit.a11y.reading_guide'), options: choices.readingGuide },
  ]);
  const pick = (row: Row, value: string) => set(row.key, (row.key === 'textScale' ? Number(value) : value) as never);
</script>

{#snippet rows(list: Row[])}
  {#each list as row (row.key)}
    <div class="kit-a11y__row">
      <Choice legend={row.legend} options={row.options} value={String(effective[row.key])} inline describedby={row.hint ? `${id}-${row.key}-hint` : undefined} onchange={(value) => pick(row, value)} />
      {#if row.hint}<p id="{id}-{row.key}-hint" class="kit-a11y__hint">{row.hint}</p>{/if}
    </div>
  {/each}
{/snippet}

{#snippet toggle(key: 'hideDecorativeImages' | 'singleKeyShortcuts' | 'underlineLinks' | 'emphasizeFocus' | 'highlightHeadings' | 'highlightControls', label: string, hint: string)}
  <label class="kit-a11y__switch">
    <span class="kit-a11y__switch-text"><strong>{label}</strong><span class="kit-a11y__hint">{hint}</span></span>
    <input type="checkbox" role="switch" checked={effective[key]} onchange={(event) => set(key, event.currentTarget.checked)} />
  </label>
{/snippet}

<div class={['kit-a11y', className]}>
  {#if snapshot.mode === 'mismatch'}
    <div class="kit-a11y__reconcile" role="group" aria-label={ui.t('kit.a11y.mismatch_choose')}>
      <Button aria-disabled={snapshot.busy} onclick={() => editor?.useAccount()}>{ui.t('kit.a11y.use_account')}</Button>
      <Button tone="primary" aria-disabled={snapshot.busy} onclick={() => editor?.useDeviceForAccount()}>{ui.t('kit.a11y.use_device')}</Button>
      <Button aria-disabled={snapshot.busy} onclick={() => editor?.sessionOnly()}>{ui.t('kit.a11y.session_only')}</Button>
    </div>
  {/if}
  {#if snapshot.conflict}
    <div class="kit-a11y__reconcile" role="group" aria-label={ui.t('kit.a11y.conflict')}>
      <Button aria-disabled={snapshot.busy} onclick={() => editor?.useConflict()}>{ui.t('kit.a11y.use_conflict')}</Button>
      <Button tone="primary" aria-disabled={snapshot.busy} onclick={() => editor?.keepConflict()}>{ui.t('kit.a11y.keep_conflict')}</Button>
    </div>
  {/if}

  <section class="kit-a11y__group" aria-labelledby="{id}-presets">
    <svelte:element this={Heading} id="{id}-presets" class="kit-a11y__title">{ui.t('kit.a11y.presets_title')}</svelte:element>
    <div class="kit-a11y__presets">
      {#each Object.keys(accessibilityPresets) as presetId (presetId)}
        {@const copy = presetCopy[presetId as AccessibilityPresetId]}
        <label class="kit-a11y__preset">
          <input
            type="checkbox"
            checked={active.includes(presetId as AccessibilityPresetId)}
            onchange={(event) => {
              // A preset whose values another preset still needs stays checked.
              event.currentTarget.checked = preset(presetId as AccessibilityPresetId, event.currentTarget.checked);
            }}
          />
          <span class="kit-a11y__switch-text"><strong>{copy[0]}</strong><span class="kit-a11y__hint">{copy[1]}</span></span>
        </label>
      {/each}
    </div>
  </section>

  <section class="kit-a11y__group" aria-labelledby="{id}-text">
    <svelte:element this={Heading} id="{id}-text" class="kit-a11y__title">{ui.t('kit.a11y.text_title')}</svelte:element>
    {@render rows(textRows)}
  </section>

  <section class="kit-a11y__group" aria-labelledby="{id}-highlights">
    <svelte:element this={Heading} id="{id}-highlights" class="kit-a11y__title">{ui.t('kit.a11y.highlights_title')}</svelte:element>
    {#each highlights as [key, label, hint] (key)}{@render toggle(key, label, hint)}{/each}
    {@render rows([{ key: 'cursorSize', legend: ui.t('kit.a11y.cursor'), options: choices.cursorSize }])}
  </section>

  <section class="kit-a11y__group" aria-labelledby="{id}-colors">
    <svelte:element this={Heading} id="{id}-colors" class="kit-a11y__title">{ui.t('kit.a11y.colors_title')}</svelte:element>
    {@render rows(colorRows)}
  </section>

  <section class="kit-a11y__group" aria-labelledby="{id}-motion">
    <svelte:element this={Heading} id="{id}-motion" class="kit-a11y__title">{ui.t('kit.a11y.motion_title')}</svelte:element>
    {@render rows(motionRows)}
    {@render toggle('hideDecorativeImages', ui.t('kit.a11y.hide_images'), ui.t('kit.a11y.hide_images_text'))}
  </section>

  <section class="kit-a11y__group" aria-labelledby="{id}-keyboard">
    <svelte:element this={Heading} id="{id}-keyboard" class="kit-a11y__title">{ui.t('kit.a11y.keyboard_title')}</svelte:element>
    {@render toggle('singleKeyShortcuts', ui.t('kit.a11y.single_key'), ui.t('kit.a11y.single_key_text'))}
  </section>

  {#if onAccount}
    <section class="kit-a11y__group" aria-labelledby="{id}-device">
      <svelte:element this={Heading} id="{id}-device" class="kit-a11y__title">{ui.t('kit.a11y.device_title')}</svelte:element>
      <p class="kit-a11y__hint">{ui.t('kit.a11y.device_text')}</p>
      <div><Button aria-disabled={snapshot.busy} onclick={copyToDevice}>{ui.t('kit.a11y.copy_device')}</Button></div>
    </section>
  {/if}

  <footer class="kit-a11y__footer">
    <div class="kit-a11y__status">
      <span role="status" class="kit-a11y__status-text">{status}</span>
      {#if undo}<LinkButton onclick={restore}>{ui.t('kit.a11y.undo')}</LinkButton>{/if}
      {#if onAccount && snapshot.mode === 'session-only'}
        <LinkButton disabled={snapshot.busy} onclick={() => editor?.saveToAccount()}>{ui.t('kit.a11y.save_account')}</LinkButton>
      {:else if onAccount && snapshot.mode === 'account' && snapshot.loaded && (snapshot.pending || !snapshot.available)}
        <LinkButton disabled={snapshot.busy} onclick={() => void editor?.saveNow()}>{ui.t('kit.a11y.retry')}</LinkButton>
      {/if}
    </div>
    <Button
      aria-disabled={snapshot.busy}
      onclick={() => changeWithUndo({}, ui.t('kit.a11y.reset_done'))}
    >{ui.t('kit.a11y.reset')}</Button>
  </footer>
</div>

<style>
  .kit-a11y {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-5);
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-a11y__group {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--kit-space-3);
  }
  .kit-a11y__title {
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
    line-height: 1.3;
  }
  .kit-a11y__row {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
  }
  .kit-a11y__hint {
    margin: 0;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-a11y__presets {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
    gap: var(--kit-space-3);
    align-self: stretch;
  }
  .kit-a11y__preset,
  .kit-a11y__switch {
    display: flex;
    align-items: flex-start;
    gap: var(--kit-space-3);
    cursor: pointer;
  }
  .kit-a11y__preset {
    padding: var(--kit-space-3);
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
  }
  .kit-a11y__switch {
    justify-content: space-between;
    align-self: stretch;
    flex-direction: row-reverse;
  }
  .kit-a11y__switch-text {
    display: flex;
    flex: 1;
    flex-direction: column;
  }
  .kit-a11y input[type='checkbox'] {
    flex: none;
    inline-size: 1.25rem;
    block-size: 1.25rem;
    margin: 0.15rem 0 0;
    accent-color: var(--kit-color-accent);
  }
  .kit-a11y input[type='checkbox']:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-a11y__reconcile {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-a11y__footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-3);
    padding-block-start: var(--kit-space-3);
    border-block-start: var(--kit-border-width) solid var(--kit-color-border);
  }
  .kit-a11y__status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--kit-space-2) var(--kit-space-4);
    color: var(--kit-color-text-muted);
  }
  /* The status region is in the page from the first render, so the text that arrives later is announced. */
  .kit-a11y__status-text:empty {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
</style>
