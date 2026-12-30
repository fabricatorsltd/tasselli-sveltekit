<script lang="ts">
  import './theme.css';
  import { onMount, tick, untrack } from 'svelte';
  import type { CeremonyClient } from './ceremony.js';
  import type { ActionCall } from './confirm.js';
  import { getUiContext } from './context.js';
  import { tabbables } from './focus.js';
  import { isolate } from '@tasselli/ui-core/isolate';
  import type { KitMessageKey } from './messages.js';
  import type { WorkflowEditorProps } from './props.js';
  import {
    addItem,
    edit,
    fromOf,
    keyFrom,
    languagesOf,
    listOf,
    missingStates,
    moveItem,
    nameOf,
    placed,
    placeOf,
    placeText,
    problemsIn,
    removeItem,
    removeLanguage,
    removeState,
    samePath,
    sizeOf,
    startsAnywhere,
    statesOf,
    textIn,
    textsIn,
    transitionsOf,
    valueAt,
    withPublishedStates,
    wordOf,
    type Drawing,
    type Path,
    type PlacedProblem,
  } from '@tasselli/ui-core/workflow-definition';
  import { setWorkflowForm } from './workflow-form.js';
  import { workflowApi, type WorkflowClient, type WorkflowDefinition, type WorkflowDetail, type WorkflowKind, type WorkflowLimits, type WorkflowSummary, type WorkflowVersion } from './workflows.js';
  import Button from './Button.svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import DataTable from './DataTable.svelte';
  import Dialog from './Dialog.svelte';
  import Feedback from './Feedback.svelte';
  import Field from './Field.svelte';
  import LinkButton from './LinkButton.svelte';
  import Notice from './Notice.svelte';
  import Select from './Select.svelte';
  import WorkflowDiagram from './WorkflowDiagram.svelte';
  import WorkflowEffects from './WorkflowEffects.svelte';
  import WorkflowStateForm from './WorkflowStateForm.svelte';
  import WorkflowTransitionForm from './WorkflowTransitionForm.svelte';

  // The workflows of a scope: which one, its languages, start, states and transitions as lists that are the editor, and a
  // diagram beside them that only shows. What is typed changes the drawing on the screen; "Save" sends the whole of it with
  // the revision it was read with, and the answer brings the problems, each shown at its place. A revision that somebody
  // else has passed is refused by the host: the screen says so, and reading again keeps both drawings.
  let { client, scope, kind: firstKind, variant: firstVariant, kindLabel, permissionLabel, webhookLabel, describe, locale, formatInstant, headingLevel = 2, onChange, onDirty, confirm = false, class: className }: WorkflowEditorProps = $props();

  const ui = getUiContext();
  const id = $props.id();
  const own = $derived(client ?? (ui.client as unknown as WorkflowClient | undefined));
  const api = $derived(own && workflowApi(own, { scope, apiBase: ui.apiBase }));
  const formatter = $derived(formatInstant ?? ui.formatInstant);
  const Heading = $derived(`h${headingLevel}` as 'h2');
  const SubHeading = $derived(`h${headingLevel + 1}` as 'h3');
  const language = $derived(locale ?? (typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined));

  let kinds = $state.raw<WorkflowKind[]>();
  let limits = $state.raw<WorkflowLimits>();
  let workflows = $state.raw<WorkflowSummary[]>([]);
  let failure = $state<{ error: unknown; retry?: () => void }>();
  let status = $state('');
  let heading = $state<HTMLElement>();
  let root = $state<HTMLElement>();
  let summaryHeading = $state<HTMLElement>();
  let gone = false;
  // Everything on the screen belongs to one workflow of one scope: an answer that comes after another choice goes nowhere.
  let epoch = 0;

  // What the person chose, and what the selects show while a question about it is open.
  let chosen = $state.raw<{ kind: string; variant: string }>({ kind: '', variant: '' });
  let picked = $state({ kind: '', variant: '' });

  let kind = $state.raw<WorkflowKind>();
  let detail = $state.raw<WorkflowDetail>();
  /** The definition in force: its states can be retired and not removed. For the first version of a variant, that of the workflow without variant. */
  let published = $state.raw<WorkflowDefinition>();
  let loading = $state(true);
  let drawing = $state.raw<Drawing>();
  /** The definition as the host has it, the one the revision of `detail` names. */
  let saved = $state.raw<WorkflowDefinition>();
  let busy = $state<'save' | 'publish' | 'create' | 'read'>();
  let conflict = $state(false);
  /** What a drawing is: the last one the host saved, changes of the person, one whose workflow is gone, or an earlier version by its number. */
  type Source = 'latest' | 'own' | 'removed' | number;
  let source = $state.raw<Source>('latest');
  /** The drawings that are not on the screen and nowhere else, so that nothing the person drew is lost. */
  let aside = $state.raw<readonly { drawing: Drawing; source: Source }[]>([]);
  /** The one entry whose form is open, as in `['states', 3]`. */
  let open = $state.raw<Path>();

  const dirty = $derived(drawing !== undefined && drawing.definition !== saved);
  const hasDraft = $derived(detail?.workflow.hasDraft === true);
  /** A field of the open entry shows something that was refused, so it is not in the drawing. */
  let held = $state(false);
  const unsaved = $derived(dirty || held);
  const hasChanges = $derived(unsaved || aside.length > 0);
  const current = $derived(workflows.find((item) => item.kind === chosen.kind && (item.variant ?? '') === chosen.variant));
  const shared = $derived(workflows.find((item) => item.kind === chosen.kind && item.variant === null));

  const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
  const codeOf = (error: unknown) => (typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined);
  const traceOf = (error: unknown) => (typeof error === 'object' && error !== null && typeof (error as { traceId?: unknown }).traceId === 'string' ? (error as { traceId: string }).traceId : undefined);
  const isConflict = (error: unknown) => codeOf(error) === 'Workflows.DraftChanged';

  const isGone = (error: unknown) => codeOf(error) === 'Workflows.NotFound';

  // The product hears of a change only, and at the end that nothing is left to lose.
  let told = false;
  $effect(() => {
    const next = hasChanges;
    untrack(() => {
      if (next !== told) onDirty?.((told = next));
    });
  });

  // The same text twice in a row would not be announced again.
  async function say(text: string) {
    if (status === text) {
      status = '';
      await tick();
    }
    status = text;
  }

  // ---- words -----------------------------------------------------------------------------------------------------

  const kindName = (key: string) => kindLabel?.(key) ?? key;
  const languageNames = $derived.by(() => {
    try {
      return new Intl.DisplayNames(language ? [language] : undefined, { type: 'language' });
    } catch {
      return undefined;
    }
  });
  function languageName(name: string): string {
    try {
      return languageNames?.of(name) ?? name;
    } catch {
      return name;
    }
  }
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

  const states = $derived(drawing ? statesOf(drawing.definition) : []);
  const transitions = $derived(drawing ? transitionsOf(drawing.definition) : []);
  const languages = $derived(drawing ? languagesOf(drawing.definition) : []);
  const stateNames = $derived(new Map(states.map((state) => [wordOf(state.key), nameOf(state, language)])));
  const stateName = (key: string) => stateNames.get(key) ?? key;
  const startKey = $derived(wordOf(valueAt(drawing?.definition, ['start', 'to'])));
  const publishedStates = $derived(new Set(statesOf(published ?? {}).map((state) => state.key)));
  const publishedTransitions = $derived(new Set(transitionsOf(detail?.current?.definition ?? {}).map((transition) => transition.key)));
  const missing = $derived(drawing ? missingStates(drawing.definition, published) : []);
  const live = $derived(states.filter((state) => state.retired !== true).length);
  const categoryKeys: Readonly<Record<string, KitMessageKey>> = { 'to-do': 'kit.workflows.category_to_do', 'in-progress': 'kit.workflows.category_in_progress', done: 'kit.workflows.category_done' };
  const nameless = $derived(ui.t('kit.workflows.nameless'));

  function route(transition: Record<string, unknown>): string {
    const from = fromOf(transition);
    const names = from.slice(0, 3).map(stateName).join(', ');
    const start = startsAnywhere(transition) ? ui.t('kit.workflows.any_state') : from.length > 3 ? ui.t('kit.workflows.and_more', { names, count: from.length - 3 }) : names || '?';
    return ui.t('kit.workflows.route', { from: start, to: wordOf(transition.to) ? stateName(wordOf(transition.to)) : '?' });
  }

  // ---- problems --------------------------------------------------------------------------------------------------

  const problemKeys: Readonly<Record<string, KitMessageKey>> = {
    Malformed: 'kit.workflows.problem_malformed',
    TooLarge: 'kit.workflows.problem_too_large',
    Missing: 'kit.workflows.problem_missing',
    InvalidKey: 'kit.workflows.problem_invalid_key',
    Duplicate: 'kit.workflows.problem_duplicate',
    InvalidEntry: 'kit.workflows.problem_invalid_entry',
    TooMany: 'kit.workflows.problem_too_many',
    TooDeep: 'kit.workflows.problem_too_deep',
    TooLong: 'kit.workflows.problem_too_long',
    InvalidText: 'kit.workflows.problem_invalid_text',
    InvalidPlaceholder: 'kit.workflows.problem_invalid_placeholder',
    UnknownLanguage: 'kit.workflows.problem_unknown_language',
    UnknownCategory: 'kit.workflows.problem_unknown_category',
    UnknownMark: 'kit.workflows.problem_unknown_mark',
    UnknownState: 'kit.workflows.problem_unknown_state',
    SameState: 'kit.workflows.problem_same_state',
    RetiredState: 'kit.workflows.problem_retired_state',
    RemovedState: 'kit.workflows.problem_removed_state',
    NobodyCan: 'kit.workflows.problem_nobody_can',
    AuditRequired: 'kit.workflows.problem_audit_required',
    UnknownPermission: 'kit.workflows.problem_unknown_permission',
    UnknownRole: 'kit.workflows.problem_unknown_role',
    UnknownTrigger: 'kit.workflows.problem_unknown_trigger',
    UnknownField: 'kit.workflows.problem_unknown_field',
    WrongField: 'kit.workflows.problem_wrong_field',
    UnknownOperator: 'kit.workflows.problem_unknown_operator',
    InvalidValue: 'kit.workflows.problem_invalid_value',
    UnknownOption: 'kit.workflows.problem_unknown_option',
    NotOffered: 'kit.workflows.problem_not_offered',
    UnknownAction: 'kit.workflows.problem_unknown_action',
    UnknownParameter: 'kit.workflows.problem_unknown_parameter',
  };
  function problemText(problem: PlacedProblem): string {
    const name = problem.code.slice('Workflows.Problem.'.length);
    return ui.t(Object.hasOwn(problemKeys, name) ? problemKeys[name]! : 'kit.workflows.problem_other', { max: problem.max ?? '' });
  }

  // Several removed states are one line: the list of states names them.
  const problems = $derived.by(() => {
    const found = (drawing?.problems ?? []).map((problem) => ({ place: placeOf(problem.path, drawing!.definition), text: problemText(problem) }));
    return found.filter((one, index) => found.findIndex((other) => other.text === one.text && samePath(other.place, one.place)) === index);
  });
  const errors = $derived.by(() => {
    const byPlace = new Map<string, string>();
    for (const { place, text } of problems) {
      const at = placeText(place);
      byPlace.set(at, byPlace.has(at) ? `${byPlace.get(at)} ${text}` : text);
    }
    return byPlace;
  });
  const errorAt = (path: Path) => errors.get(placeText(path));
  const countIn = (path: Path) => problemsIn(drawing?.problems ?? [], path).length;
  const problemCount = (count: number) => ui.t(count === 1 ? 'kit.workflows.problems_one' : 'kit.workflows.problems_other', { count });

  function placeName(place: Path): string {
    const [section, index] = place;
    if (typeof index === 'number' && section === 'states') return ui.t('kit.workflows.place_state', { name: isolate(nameOf(states[index] ?? {}, language) || nameless) });
    if (typeof index === 'number' && section === 'transitions') return ui.t('kit.workflows.place_transition', { name: isolate(nameOf(transitions[index] ?? {}, language) || nameless) });
    const keys: Readonly<Record<string, KitMessageKey>> = { languages: 'kit.workflows.languages', start: 'kit.workflows.start', states: 'kit.workflows.states', transitions: 'kit.workflows.transitions' };
    return typeof section === 'string' && Object.hasOwn(keys, section) ? ui.t(keys[section]!) : ui.t('kit.workflows.whole');
  }

  // Opens the entry a place is in, and moves focus to its control, or to the nearest one around it.
  async function focus(path: Path) {
    if ((path[0] === 'states' || path[0] === 'transitions') && typeof path[1] === 'number') {
      if (open && !samePath(open, path.slice(0, 2)) && stopped()) return;
      open = path.slice(0, 2);
    }
    await tick();
    for (let place = path; place.length > 0; place = place.slice(0, -1)) {
      const text = placeText(place);
      const element = [...(root?.querySelectorAll<HTMLElement>('[data-kit-path]') ?? [])].find((item) => item.dataset.kitPath === text);
      if (!element) continue;
      (tabbables(element)[0] ?? element).focus();
      return;
    }
    heading?.focus();
  }

  // A refused key would be lost with its field, and the old one published for good: the person settles it first.
  function stopped(): boolean {
    if (!held || !open) return false;
    void focus([...open, 'key']);
    void say(ui.t('kit.workflows.key_refused'));
    return true;
  }

  function apply(change: (drawing: Drawing) => Drawing) {
    if (!drawing) return;
    drawing = change(drawing);
    source = 'own';
    // "Saved" is not true of what is on the screen any more.
    status = '';
  }

  setWorkflowForm({
    get drawing() {
      return drawing!;
    },
    get kind() {
      return kind!;
    },
    get limits() {
      return limits!;
    },
    get locale() {
      return language;
    },
    apply,
    errorAt,
    say: (text) => void say(text),
    hold: (refused) => (held = refused),
    focus,
    label: (text, key) => textIn(text, language) || key,
    languageName,
    stateName,
    permissionLabel: (permission) => permissionLabel?.(permission) ?? permission,
    webhookLabel: (type) => webhookLabel?.(type) ?? type,
    describe: (what, key, description) => describe?.(what, key, description) ?? (description || key),
  });

  // ---- reading ---------------------------------------------------------------------------------------------------

  onMount(() => {
    void start();
    return () => {
      gone = true;
      if (told) onDirty?.(false);
    };
  });

  let shownScope = untrack(() => scope);
  $effect(() => {
    const next = scope;
    untrack(() => {
      if (next === shownScope) return;
      shownScope = next;
      void start();
    });
  });

  /** Runs `work` for the workflow on the screen: an answer after another choice, or after the editor left, is dropped. */
  function here<T>(work: Promise<T>): Promise<T> {
    const at = epoch;
    return new Promise((resolve, reject) => void work.then((value) => at === epoch && !gone && resolve(value), (error) => at === epoch && !gone && reject(error)));
  }

  function clear() {
    epoch += 1;
    detail = undefined;
    drawing = undefined;
    saved = undefined;
    published = undefined;
    aside = [];
    source = 'latest';
    conflict = false;
    open = undefined;
    busy = undefined;
    failure = undefined;
    status = '';
    publishOpen = false;
    historyOpen = false;
    leaveOpen = false;
  }

  async function start() {
    clear();
    kinds = undefined;
    workflows = [];
    loading = true;
    try {
      if (!api) throw new TypeError('The workflow editor needs the BFF client.');
      const [offered, listed] = await here(Promise.all([api.kinds(), api.list()]));
      kinds = offered.kinds;
      limits = offered.limits;
      workflows = listed.workflows;
      const first = kinds.find((item) => item.key === firstKind) ?? kinds[0];
      await choose({ kind: first?.key ?? '', variant: first && first.key === firstKind ? (firstVariant ?? '') : '' });
    } catch (error) {
      loading = false;
      failure = { error, retry: () => void start() };
    }
  }

  async function choose(next: { kind: string; variant: string }) {
    clear();
    chosen = next;
    picked = { ...next };
    kind = kinds?.find((item) => item.key === next.kind);
    await read();
  }

  /** Reads the chosen workflow, or finds that there is none. */
  async function read() {
    if (!api || !kind) {
      loading = false;
      return;
    }
    loading = true;
    try {
      const { kind: name, variant } = chosen;
      // The custom fields are those of the variant.
      const offered = variant ? await here(api.kinds(variant)) : undefined;
      if (offered) kind = offered.kinds.find((item) => item.key === name) ?? kind;
      if (current) take(await here(latest(current)));
    } catch (error) {
      if (isGone(error) && current) await vanished(current.id);
      else failure = { error, retry: () => ((failure = undefined), void read()) };
    } finally {
      loading = false;
    }
  }

  interface Latest {
    found: WorkflowDetail;
    /** The workflow of every variant, for one that has no version of its own: its states are the published ones. */
    common?: WorkflowDetail | undefined;
  }
  async function latest(workflow: WorkflowSummary): Promise<Latest> {
    const base = workflow.version === null && shared && shared.id !== workflow.id ? shared : undefined;
    const [found, common] = await Promise.all([api!.get(workflow.id), base ? api!.get(base.id) : undefined]);
    return { found, common };
  }
  function know({ found, common }: Latest) {
    published = (found.current ?? common?.current)?.definition;
    workflows = workflows.map((item) => [found, common].find((other) => other?.workflow.id === item.id)?.workflow ?? item);
  }

  // The workflow is not there any more: somebody else threw it away before it had a version. The drawing is kept, and goes
  // on the screen again once the variant has a workflow.
  async function vanished(id: string) {
    if (!api) return;
    failure = undefined;
    try {
      const listed = await here(api.list());
      workflows = listed.workflows;
      if (current?.id === id) return void (failure = { error: { code: 'Workflows.NotFound' }, retry: () => ((failure = undefined), void read()) });
      aside = [...(drawing ? [{ drawing, source: dirty ? source : ('removed' as const) }] : []), ...aside.filter((item) => item.source !== 'latest')];
      detail = undefined;
      drawing = undefined;
      saved = undefined;
      published = undefined;
      conflict = false;
      open = undefined;
      publishOpen = false;
      historyOpen = false;
      if (current) await read();
      await say(ui.t('kit.workflows.gone'));
      heading?.focus();
    } catch (error) {
      failure = { error, retry: () => void vanished(id) };
    }
  }

  /** Puts what the host answered on the screen. */
  function take(answer: Latest) {
    const { found } = answer;
    detail = found;
    know(answer);
    const content = found.draft ?? found.current;
    saved = content?.definition ?? {};
    source = 'latest';
    drawing = { definition: saved, problems: placed(content?.problems ?? [], saved) };
    // The entry that was open may be another one now.
    open = undefined;
  }

  // ---- choosing another workflow ---------------------------------------------------------------------------------

  let leaveOpen = $state(false);
  function pick() {
    const next = { kind: picked.kind, variant: picked.kind === chosen.kind ? picked.variant : '' };
    if (next.kind === chosen.kind && next.variant === chosen.variant) return;
    if (hasChanges) leaveOpen = true;
    else void choose(next);
  }
  // Closed without leaving: the selects go back to what is on the screen.
  $effect(() => {
    if (!leaveOpen) untrack(() => (picked = { ...chosen }));
  });

  const kindOptions = $derived((kinds ?? []).map((item) => ({ value: item.key, label: kindName(item.key) })));
  const variantOptions = $derived.by(() => {
    const offered = kinds?.find((item) => item.key === chosen.kind)?.variants ?? [];
    const drawn = workflows.filter((item) => item.kind === chosen.kind && item.variant !== null).map((item) => item.variant!);
    const names = new Map(offered.map((option) => [option.key, textIn(option.label, language) || option.key]));
    // A variant that the host no longer offers keeps its workflow.
    for (const name of drawn) if (!names.has(name)) names.set(name, name);
    if (names.size === 0) return [];
    return [{ value: '', label: ui.t('kit.workflows.variant_shared') }, ...[...names].map(([value, label]) => ({ value, label: drawn.includes(value) ? ui.t('kit.workflows.variant_own', { name: label }) : label }))];
  });

  async function create() {
    if (!api || busy) return;
    busy = 'create';
    failure = undefined;
    try {
      const made = await here(api.create(chosen.kind, chosen.variant));
      workflows = [...workflows.filter((item) => item.id !== made.workflow.id), made.workflow];
      onChange?.();
      busy = undefined;
      await read();
      await say(ui.t('kit.workflows.created'));
      heading?.focus();
    } catch (error) {
      failure = { error, retry: () => void create() };
    } finally {
      busy = undefined;
    }
  }

  // ---- saving ----------------------------------------------------------------------------------------------------

  async function refused(error: unknown) {
    if (isConflict(error)) conflict = true;
    else if (isGone(error) && detail) return vanished(detail.workflow.id);
    else failure = { error };
  }

  /** Whether the host has what is on the screen now. */
  async function save(): Promise<boolean> {
    if (!api || !drawing || !detail || busy || stopped()) return false;
    failure = undefined;
    if (limits && sizeOf(drawing.definition) > limits.bytes) {
      failure = { error: { code: 'Workflows.Invalid' } };
      drawing = { ...drawing, problems: [...drawing.problems.filter((problem) => problem.code !== 'Workflows.Problem.TooLarge'), { code: 'Workflows.Problem.TooLarge', max: limits.bytes, path: [] }] };
      return false;
    }
    busy = 'save';
    const sent = drawing;
    try {
      const answer = await here(api.saveDraft(detail.workflow.id, detail.workflow.revision, sent.definition));
      detail = answer;
      if (answer.current) published = answer.current.definition;
      workflows = workflows.map((item) => (item.id === answer.workflow.id ? answer.workflow : item));
      saved = sent.definition;
      conflict = false;
      aside = [];
      const found = placed(answer.draft?.problems ?? [], sent.definition);
      // What was typed while it was on its way stays, unsaved, and its problems are those of the next save.
      if (drawing === sent) {
        drawing = { definition: sent.definition, problems: found };
        source = 'latest';
      }
      onChange?.();
      // A state published since in the shared workflow: read which one, to offer it back.
      if (answer.workflow.version === null && found.some((problem) => problem.code === 'Workflows.Problem.RemovedState')) await readShared();
      await say(found.length === 0 ? ui.t('kit.workflows.saved') : ui.t('kit.workflows.saved_with_problems', { problems: problemCount(found.length) }));
      return drawing.definition === saved;
    } catch (error) {
      await refused(error);
      return false;
    } finally {
      busy = undefined;
    }
  }

  async function readShared() {
    if (!api || !detail || !shared) return;
    try {
      know({ found: detail, common: await here(api.get(shared.id)) });
    } catch (error) {
      failure = { error, retry: () => ((failure = undefined), void readShared()) };
    }
  }

  // Reads what the host has now. What is on the screen is set aside, never thrown away, unless the two are the same.
  async function readAgain() {
    if (!api || !detail || !drawing || busy || stopped()) return;
    busy = 'read';
    failure = undefined;
    try {
      const found = await here(latest(detail.workflow));
      // What the host had before is worth nothing now; what the person changed is.
      const kept = [...(dirty ? [{ drawing, source }] : []), ...aside.filter((item) => item.source !== 'latest')];
      take(found);
      conflict = false;
      aside = kept.filter((item) => !isSame(item.drawing.definition, saved));
      await say(ui.t('kit.workflows.read_done'));
      heading?.focus();
    } catch (error) {
      await refused(error);
    } finally {
      busy = undefined;
    }
  }

  /** Puts a drawing that was aside on the screen, and the one on the screen in its place. */
  async function swap(index: number) {
    const next = aside[index];
    if (!next || !drawing || stopped()) return;
    aside = aside.map((item, place) => (place === index ? { drawing: drawing!, source } : item));
    ({ drawing, source } = next);
    open = undefined;
    await say(ui.t('kit.workflows.on_screen', { name: sourceName(source) }));
  }
  const sourceName = (what: Source) => (what === 'own' ? ui.t('kit.workflows.source_own') : what === 'latest' ? ui.t('kit.workflows.source_latest') : what === 'removed' ? ui.t('kit.workflows.source_removed') : ui.t('kit.workflows.source_version', { number: what }));
  // Two drawings of the person's own get a number.
  const asideName = (index: number) => {
    const { source: what } = aside[index]!;
    const same = aside.filter((item) => item.source === what).length;
    return same < 2 ? sourceName(what) : ui.t('kit.workflows.source_numbered', { name: sourceName(what), number: aside.slice(0, index + 1).filter((item) => item.source === what).length });
  };

  // ---- publishing ------------------------------------------------------------------------------------------------

  let publishOpen = $state(false);
  let publishing = $state.raw<{ id: string; revision: number }>();
  const canPublish = $derived(dirty || hasDraft);

  // The host publishes a revision, so what is on the screen is saved first and nothing is published that was not looked at.
  async function publish() {
    if (!canPublish || busy || stopped()) return;
    failure = undefined;
    if (dirty && !(await save())) return;
    if (!drawing || !detail) return;
    if (drawing.problems.length > 0) {
      await say(ui.t('kit.workflows.publish_problems'));
      summaryHeading?.focus();
      return;
    }
    publishing = { id: detail.workflow.id, revision: detail.workflow.revision };
    publishOpen = true;
  }

  // A publication whose outcome is unknown, or that was done already, comes back as no value: the workflow is read again,
  // or a second try would find its own first one and look like the work of somebody else.
  async function sendPublication(call?: ActionCall): Promise<WorkflowVersion | undefined> {
    if (!api || !publishing) throw new TypeError('The workflow editor needs the BFF client.');
    try {
      return await here(api.publish(publishing.id, publishing.revision, call));
    } catch (error) {
      const failed = error as { code?: unknown; outcomeUnknown?: unknown } | undefined;
      if (failed?.code === 'Bff.OneTimeResponseAlreadyDelivered' || failed?.code === 'Bff.OutcomeUnknown' || failed?.outcomeUnknown === true) return undefined;
      throw error;
    }
  }

  async function publicationDone(value: unknown) {
    const version = value as WorkflowVersion | undefined;
    onChange?.();
    const isRead = await reread();
    if (!version && !isRead) return;
    await say(version ? ui.t('kit.workflows.published', { number: version.number }) : ui.t('kit.workflows.publish_unknown'));
  }

  // The dialog says why; the page behind it follows: the problems of a refused draft, or that somebody else saved one.
  function publicationRefused(error: unknown) {
    if (isConflict(error)) conflict = true;
    else if (codeOf(error) === 'Workflows.Invalid') void reread();
    else if (isGone(error) && detail) void vanished(detail.workflow.id);
  }

  /** The workflow again, after a write. Changes made on the screen meanwhile keep the revision they began with. */
  async function reread(): Promise<boolean> {
    if (!api || !detail) return false;
    const before = drawing;
    try {
      const answer = await here(latest(detail.workflow));
      if (before && before.definition !== saved) {
        know(answer);
        conflict = answer.found.workflow.revision !== detail.workflow.revision;
      } else take(answer);
      return true;
    } catch (error) {
      if (isGone(error)) await vanished(detail.workflow.id);
      else failure = { error, retry: () => ((failure = undefined), void reread()) };
      return false;
    }
  }

  // ---- throwing away ---------------------------------------------------------------------------------------------

  const removesWorkflow = $derived(hasDraft && detail?.workflow.version === null);

  // What a confirmation is about: this revision of this workflow in this scope.
  const confirmed = $derived(JSON.stringify([scope, detail?.workflow.id, detail?.workflow.revision]));

  async function discard(): Promise<void> {
    if (!api || !detail || !hasDraft) return;
    await here(api.discardDraft(detail.workflow.id, detail.workflow.revision));
  }

  async function discarded() {
    failure = undefined;
    if (!hasDraft && drawing && saved) {
      const content = detail?.current;
      drawing = { definition: saved, problems: placed(content?.problems ?? [], saved) };
      aside = [];
      source = 'latest';
      open = undefined;
      return say(ui.t('kit.workflows.discarded'));
    }
    const removed = removesWorkflow;
    const own = detail?.workflow.id;
    onChange?.();
    if (removed) {
      workflows = workflows.filter((item) => item.id !== own);
      await choose(chosen);
    } else {
      drawing = saved ? { definition: saved, problems: [] } : undefined;
      aside = [];
      source = 'latest';
      await reread();
    }
    await say(ui.t(removed ? 'kit.workflows.discarded_workflow' : 'kit.workflows.discarded'));
  }

  // ---- earlier versions ------------------------------------------------------------------------------------------

  let historyOpen = $state(false);
  let history = $state.raw<{ versions?: WorkflowVersion[]; error?: unknown; shown?: { number: number; definition: WorkflowDefinition }; reading?: number }>({});

  async function openHistory() {
    if (!api || !detail) return;
    history = {};
    historyOpen = true;
    try {
      history = { versions: (await here(api.versions(detail.workflow.id))).versions };
    } catch (error) {
      history = { error };
    }
  }

  async function look(number: number) {
    if (!api || !detail || history.reading !== undefined) return;
    history = { ...history, error: undefined, reading: number };
    try {
      const shown = await here(api.version(detail.workflow.id, number));
      history = { ...history, shown, reading: undefined };
      await tick();
      document.getElementById(`${id}-version`)?.focus();
    } catch (error) {
      history = { ...history, error, reading: undefined };
    }
  }

  function takeVersion() {
    const { shown } = history;
    if (!shown || !drawing) return;
    if (held) historyOpen = false;
    if (stopped()) return;
    const retired = missingStates(shown.definition, published).length;
    // What was on the screen and nowhere else can be brought back.
    if (dirty) aside = [{ drawing, source }, ...aside];
    drawing = { definition: withPublishedStates(shown.definition, published), problems: [] };
    source = shown.number;
    open = undefined;
    historyOpen = false;
    void say(ui.t(retired > 0 ? 'kit.workflows.version_taken_retired' : 'kit.workflows.version_taken', { number: shown.number, count: retired }));
  }

  // ---- the lists -------------------------------------------------------------------------------------------------

  const isOpen = (section: string, index: number) => open?.[0] === section && open[1] === index;
  function toggle(section: 'states' | 'transitions', index: number) {
    if (!stopped()) open = isOpen(section, index) ? undefined : [section, index];
  }

  let stateDraft = $state('');
  let transitionDraft = $state('');

  async function addState(event: SubmitEvent) {
    event.preventDefault();
    if (!drawing || !limits || live >= limits.states || stopped()) return;
    const name = stateDraft.trim();
    const index = states.length;
    const key = keyFrom(name, states.map((state) => wordOf(state.key)), 'state');
    apply((before) => {
      const next = addItem(before, ['states'], { key, label: name ? { [languages[0] ?? 'en']: name } : {}, category: index === 0 ? 'to-do' : 'in-progress' });
      return index === 0 && !startKey ? edit(next, ['start', 'to'], key) : next;
    });
    stateDraft = '';
    await focus(['states', index]);
  }

  async function addTransition(event: SubmitEvent) {
    event.preventDefault();
    if (!drawing || !limits || transitions.length >= limits.transitions || stopped()) return;
    const name = transitionDraft.trim();
    const index = transitions.length;
    const key = keyFrom(name, transitions.map((transition) => wordOf(transition.key)), 'transition');
    apply((before) => addItem(before, ['transitions'], { key, from: [], to: '', label: name ? { [languages[0] ?? 'en']: name } : {} }));
    transitionDraft = '';
    await focus(['transitions', index, 'from']);
  }

  async function move(section: 'states' | 'transitions', index: number, to: number) {
    const count = section === 'states' ? states.length : transitions.length;
    if (to < 0 || to >= count || stopped()) return;
    apply((before) => moveItem(before, [section], index, to));
    if (open?.[0] === section) open = open[1] === index ? [section, to] : open[1] === to ? [section, index] : open;
    void say(ui.t('kit.workflows.moved_to', { place: to + 1, count }));
    await tick();
    root?.querySelector<HTMLElement>(`[data-kit-entry='${section}-${to}'] [data-kit-move='${to < index ? 'up' : 'down'}']`)?.focus();
  }

  async function remove(section: 'states' | 'transitions', index: number) {
    if (!isOpen(section, index) && stopped()) return;
    const name = nameOf((section === 'states' ? states : transitions)[index] ?? {}, language) || nameless;
    apply((before) => (section === 'states' ? removeState(before, index) : removeItem(before, [section], index)));
    if (open?.[0] === section) open = open[1] === index ? undefined : (open[1] as number) > index ? [section, (open[1] as number) - 1] : open;
    void say(ui.t('kit.workflows.removed', { name: isolate(name) }));
    await tick();
    const left = section === 'states' ? states.length : transitions.length;
    const next = left > 0 ? root?.querySelector<HTMLElement>(`[data-kit-entry='${section}-${Math.min(index, left - 1)}'] button`) : undefined;
    (next ?? document.getElementById(`${id}-${section}`))?.focus();
  }

  let languageDraft = $state('');
  let languageError = $state<string>();
  const languageOptions = $derived((kind?.languages ?? []).filter((name) => !languages.some((other) => other.toLowerCase() === name.toLowerCase())).map((name) => ({ value: name, label: languageName(name) })));
  async function addLanguage(event: SubmitEvent) {
    event.preventDefault();
    const name = languageDraft.trim();
    if (!name) return;
    if (languages.some((other) => other.toLowerCase() === name.toLowerCase())) return void (languageError = ui.t('kit.workflows.problem_duplicate'));
    if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(name)) return void (languageError = ui.t('kit.workflows.language_invalid'));
    languageError = undefined;
    apply((before) => addItem(before, ['languages'], name));
    languageDraft = '';
    await say(ui.t('kit.workflows.added', { name: languageName(name) }));
  }
  async function dropLanguage(index: number) {
    const name = languageName(languages[index]!);
    apply((before) => removeLanguage(before, index));
    void say(ui.t('kit.workflows.removed', { name }));
    await tick();
    document.getElementById(`${id}-languages`)?.focus();
  }
  async function firstLanguage(index: number) {
    const name = languageName(languages[index]!);
    apply((before) => moveItem(before, ['languages'], index, 0));
    void say(ui.t('kit.workflows.language_first_done', { name }));
    await tick();
    document.getElementById(`${id}-languages`)?.focus();
  }

  const startOptions = $derived.by(() => {
    const options = states.filter((state) => wordOf(state.key) && (state.retired !== true || state.key === startKey)).map((state) => ({ value: wordOf(state.key), label: nameOf(state, language) }));
    const once = options.filter((option, index) => options.findIndex((other) => other.value === option.value) === index);
    return !startKey || once.some((option) => option.value === startKey) ? once : [...once, { value: startKey, label: startKey }];
  });
  const hasStartEffects = $derived(kind?.startEffects === true || listOf(valueAt(drawing?.definition, ['start', 'then'])).length > 0);

  const busyText = $derived(busy === 'save' ? ui.t('kit.workflows.saving') : busy === 'read' || (loading && drawing) ? ui.t('kit.table.loading') : '');
</script>

<svelte:window
  onbeforeunload={(event) => {
    if (hasChanges) event.preventDefault();
  }}
/>

{#snippet marks(section: 'states' | 'transitions', index: number)}
  {@const count = countIn([section, index])}
  {#if count > 0}<span class="kit-flow__mark kit-flow__mark--problem">{problemCount(count)}</span>{/if}
{/snippet}

{#snippet tools(section: 'states' | 'transitions', index: number, count: number, name: string, removable: boolean)}
  <span class="kit-flow__tools">
    <Button small aria-expanded={isOpen(section, index)} aria-controls={isOpen(section, index) ? `${id}-${section}-${index}` : undefined} aria-label={ui.t('kit.workflows.edit_label', { name })} onclick={() => toggle(section, index)}>{ui.t(isOpen(section, index) ? 'kit.workflows.close' : 'kit.workflows.edit')}</Button>
    {#if count > 1}
      <Button small data-kit-move="up" aria-disabled={index === 0 || undefined} aria-label={ui.t('kit.workflows.move_up_label', { name })} onclick={() => void move(section, index, index - 1)}>{ui.t('kit.workflows.move_up')}</Button>
      <Button small data-kit-move="down" aria-disabled={index === count - 1 || undefined} aria-label={ui.t('kit.workflows.move_down_label', { name })} onclick={() => void move(section, index, index + 1)}>{ui.t('kit.workflows.move_down')}</Button>
    {/if}
    {#if removable}<Button small aria-label={ui.t('kit.workflows.remove_label', { name })} onclick={() => void remove(section, index)}>{ui.t('kit.workflows.remove')}</Button>{/if}
  </span>
{/snippet}

<div bind:this={root} class={['kit-flow', className]}>
  <svelte:element this={Heading} bind:this={heading} tabindex="-1" class="kit-flow__title">{ui.t('kit.workflows.title')}</svelte:element>
  <p class="kit-flow__text">{ui.t('kit.workflows.intro')}</p>

  {#if kindOptions.length > 1 || variantOptions.length > 0}
    <div class="kit-flow__choose">
      {#if kindOptions.length > 1}<Select label={ui.t('kit.workflows.kind')} options={kindOptions} bind:value={picked.kind} onchange={pick} />{/if}
      {#if variantOptions.length > 0}<Select label={ui.t('kit.workflows.variant')} options={variantOptions} bind:value={picked.variant} onchange={pick} />{/if}
    </div>
  {/if}

  {#if failure}
    <Notice kind="error" error={failure.error}>
      {#snippet actions()}{#if failure?.retry}<Button small onclick={() => failure?.retry?.()}>{ui.t('kit.workflows.retry')}</Button>{/if}{/snippet}
    </Notice>
  {/if}

  {#if loading && !drawing}
    <p class="kit-flow__text" role="status">{ui.t('kit.table.loading')}</p>
  {:else if kinds && !failure && !drawing}
    {#if aside.length > 0}<Notice kind="warning" text={ui.t('kit.workflows.gone_text')} />{/if}
    {#if chosen.variant && shared?.version}
      <p class="kit-flow__text">{ui.t('kit.workflows.uses_shared')}</p>
      <div><Button tone="primary" aria-disabled={busy !== undefined || undefined} onclick={() => void create()}>{ui.t('kit.workflows.create')}</Button></div>
    {:else}
      <p class="kit-flow__text">{ui.t('kit.workflows.none')}</p>
    {/if}
  {/if}

  {#if drawing && detail && kind && limits}
    <p class="kit-flow__state">
      <span class="kit-flow__mark">{detail.workflow.version ? ui.t('kit.workflows.version_of', { number: detail.workflow.version.number, date: instantText(detail.workflow.version.at) }) : ui.t('kit.workflows.never_published')}</span>
      {#if hasDraft}<span class="kit-flow__mark">{ui.t('kit.workflows.has_draft')}</span>{/if}
      {#if unsaved}<span class="kit-flow__mark kit-flow__mark--strong">{ui.t('kit.workflows.unsaved')}</span>{/if}
    </p>

    {#if conflict}
      <Notice kind="warning" text={ui.t(unsaved ? 'kit.workflows.conflict_own' : 'kit.workflows.conflict')}>
        {#snippet actions()}<Button small aria-disabled={busy !== undefined || undefined} onclick={() => void readAgain()}>{ui.t('kit.workflows.read_again')}</Button>{/snippet}
      </Notice>
    {/if}
    {#if aside.length > 0}
      <Notice kind="info" text={ui.t('kit.workflows.aside', { name: sourceName(source) })}>
        {#snippet actions()}{#each aside as _, index (index)}<Button small onclick={() => void swap(index)}>{ui.t('kit.workflows.aside_show', { name: asideName(index) })}</Button>{/each}{/snippet}
      </Notice>
    {/if}

    {#if problems.length > 0}
      <section class="kit-flow__problems" aria-labelledby="{id}-problems">
        <svelte:element this={SubHeading} bind:this={summaryHeading} id="{id}-problems" tabindex="-1">{problemCount(problems.length)}</svelte:element>
        <p class="kit-flow__text">{ui.t(hasDraft || dirty ? 'kit.workflows.problems_text' : 'kit.workflows.problems_in_force')}</p>
        <ul>
          {#each problems as problem, index (index)}
            <li>
              {#if problem.place.length > 0}<LinkButton onclick={() => void focus(problem.place)}>{placeName(problem.place)}</LinkButton>{:else}<strong>{placeName(problem.place)}</strong>{/if}
              <span>{problem.text}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <div class="kit-flow__layout">
      <div class="kit-flow__lists">
        <section aria-labelledby="{id}-languages" data-kit-path={placeText(['languages'])}>
          <svelte:element this={SubHeading} id="{id}-languages" tabindex="-1">{ui.t('kit.workflows.languages')}</svelte:element>
          <p class="kit-flow__text">{ui.t('kit.workflows.languages_text')}</p>
          {#if errorAt(['languages'])}<p class="kit-flow__error">{errorAt(['languages'])}</p>{/if}
          <ul class="kit-flow__list">
            {#each languages as name, index (index)}
              {@const label = languageName(name) || '?'}
              {@const texts = textsIn(drawing.definition, name)}
              <li data-kit-path={placeText(['languages', index])}>
                <div class="kit-flow__row">
                  <span class="kit-flow__name"><strong>{label}</strong>{#if index === 0}<span class="kit-flow__meta">{ui.t('kit.workflows.language_first')}</span>{/if}{#if errorAt(['languages', index])}<span class="kit-flow__error">{errorAt(['languages', index])}</span>{/if}</span>
                  <span class="kit-flow__tools">
                    {#if index > 0}<Button small aria-label={ui.t('kit.workflows.language_make_first_label', { name: label })} onclick={() => void firstLanguage(index)}>{ui.t('kit.workflows.language_make_first')}</Button>{/if}
                    {#if languages.length > 1 && texts > 0}
                      <ConfirmDialog title={ui.t('kit.workflows.language_remove_title', { name: label })} description={ui.t('kit.workflows.language_remove_text', { count: texts })} confirmLabel={ui.t('kit.workflows.remove')} tone="danger" action={() => undefined} onDone={() => void dropLanguage(index)} returnFocus={() => document.getElementById(`${id}-languages`)}>
                        {#snippet trigger(props)}<Button small {...props} aria-label={ui.t('kit.workflows.remove_label', { name: label })}>{ui.t('kit.workflows.remove')}</Button>{/snippet}
                      </ConfirmDialog>
                    {:else if languages.length > 1}
                      <Button small aria-label={ui.t('kit.workflows.remove_label', { name: label })} onclick={() => void dropLanguage(index)}>{ui.t('kit.workflows.remove')}</Button>
                    {/if}
                  </span>
                </div>
              </li>
            {/each}
          </ul>
          {#if languages.length >= limits.languages}
            <p class="kit-flow__text">{ui.t('kit.workflows.at_most', { count: limits.languages })}</p>
          {:else if kind.languages.length === 0 || languageOptions.length > 0}
            <form class="kit-flow__add" method="POST" novalidate onsubmit={addLanguage}>
              {#if kind.languages.length === 0}
                <Field label={ui.t('kit.workflows.language_add')} name="{id}-language" bind:value={languageDraft} hint={ui.t('kit.workflows.language_hint')} error={languageError} autocomplete="off" autocapitalize="off" maxlength={35} />
              {:else}
                <Select label={ui.t('kit.workflows.language_add')} placeholder options={languageOptions} bind:value={languageDraft} error={languageError} />
              {/if}
              <Button type="submit" aria-label={ui.t('kit.workflows.language_add')} aria-disabled={!languageDraft.trim() || undefined}>{ui.t('kit.workflows.add')}</Button>
            </form>
          {/if}
        </section>

        <section aria-labelledby="{id}-states" data-kit-path={placeText(['states'])}>
          <svelte:element this={SubHeading} id="{id}-states" tabindex="-1">{ui.t('kit.workflows.states')}</svelte:element>
          <p class="kit-flow__text">{ui.t('kit.workflows.states_text')}</p>
          {#if errorAt(['states'])}<p class="kit-flow__error">{errorAt(['states'])}</p>{/if}
          {#if missing.length > 0}
            <Notice kind="warning" live={false} text={ui.t('kit.workflows.states_missing', { names: missing.map((state) => nameOf(state, language)).join(', ') })}>
              {#snippet actions()}<Button small onclick={() => { apply((before) => edit(before, ['states'], withPublishedStates(before.definition, published).states)); document.getElementById(`${id}-states`)?.focus(); }}>{ui.t('kit.workflows.states_bring_back')}</Button>{/snippet}
            </Notice>
          {/if}
          <ol class="kit-flow__list">
            {#each states as state, index (index)}
              {@const name = nameOf(state, language) || nameless}
              {@const inForce = publishedStates.has(state.key)}
              <li data-kit-entry="states-{index}" data-kit-path={isOpen('states', index) ? undefined : placeText(['states', index])}>
                <div class="kit-flow__row">
                  <span class="kit-flow__name">
                    <strong><bdi>{name}</bdi></strong>
                    <span class="kit-flow__meta">{typeof state.category === 'string' && Object.hasOwn(categoryKeys, state.category) ? ui.t(categoryKeys[state.category]!) : wordOf(state.category)}{state.key === startKey && startKey ? `, ${ui.t('kit.workflows.is_start')}` : ''}{state.retired === true ? `, ${ui.t('kit.workflows.is_retired')}` : ''}</span>
                    {@render marks('states', index)}
                  </span>
                  {@render tools('states', index, states.length, isolate(name), !inForce)}
                </div>
                {#if isOpen('states', index)}
                  <div class="kit-flow__form" id="{id}-states-{index}" role="group" aria-label={ui.t('kit.workflows.place_state', { name: isolate(name) })} data-kit-path={placeText(['states', index])}>
                    {#if errorAt(['states', index])}<p class="kit-flow__error">{errorAt(['states', index])}</p>{/if}
                    <WorkflowStateForm {index} published={inForce} />
                  </div>
                {/if}
              </li>
            {/each}
          </ol>
          {#if live >= limits.states}
            <p class="kit-flow__text">{ui.t('kit.workflows.at_most', { count: limits.states })}</p>
          {:else}
            <form class="kit-flow__add" method="POST" novalidate onsubmit={addState}>
              <Field label={ui.t('kit.workflows.state_new')} name="{id}-state" bind:value={stateDraft} maxlength={limits.titleLength} autocomplete="off" />
              <Button type="submit">{ui.t('kit.workflows.state_add')}</Button>
            </form>
          {/if}
        </section>

        <section aria-labelledby="{id}-start" data-kit-path={placeText(['start'])}>
          <svelte:element this={SubHeading} id="{id}-start">{ui.t('kit.workflows.start')}</svelte:element>
          <div data-kit-path={placeText(['start', 'to'])}>
            <Select label={ui.t('kit.workflows.start_state')} placeholder options={startOptions} value={startKey} error={errorAt(['start', 'to'])} onchange={(value) => apply((before) => edit(before, ['start', 'to'], value))} />
          </div>
          {#if hasStartEffects}
            <p class="kit-flow__text">{ui.t('kit.workflows.start_effects')}</p>
            <WorkflowEffects path={['start', 'then']} atStart />
          {/if}
        </section>

        <section aria-labelledby="{id}-transitions" data-kit-path={placeText(['transitions'])}>
          <svelte:element this={SubHeading} id="{id}-transitions" tabindex="-1">{ui.t('kit.workflows.transitions')}</svelte:element>
          <p class="kit-flow__text">{ui.t(kind.triggers.length > 0 ? 'kit.workflows.transitions_text_trigger' : 'kit.workflows.transitions_text')}</p>
          {#if errorAt(['transitions'])}<p class="kit-flow__error">{errorAt(['transitions'])}</p>{/if}
          <ol class="kit-flow__list">
            {#each transitions as transition, index (index)}
              {@const name = nameOf(transition, language) || nameless}
              <li data-kit-entry="transitions-{index}" data-kit-path={isOpen('transitions', index) ? undefined : placeText(['transitions', index])}>
                <div class="kit-flow__row">
                  <span class="kit-flow__name">
                    <strong><bdi>{name}</bdi></strong>
                    <span class="kit-flow__meta">{route(transition)}</span>
                    {@render marks('transitions', index)}
                  </span>
                  {@render tools('transitions', index, transitions.length, isolate(name), true)}
                </div>
                {#if isOpen('transitions', index)}
                  <div class="kit-flow__form" id="{id}-transitions-{index}" role="group" aria-label={ui.t('kit.workflows.place_transition', { name: isolate(name) })} data-kit-path={placeText(['transitions', index])}>
                    {#if errorAt(['transitions', index])}<p class="kit-flow__error">{errorAt(['transitions', index])}</p>{/if}
                    <WorkflowTransitionForm {index} published={publishedTransitions.has(transition.key)} headingLevel={headingLevel + 2} />
                  </div>
                {/if}
              </li>
            {/each}
          </ol>
          {#if transitions.length >= limits.transitions}
            <p class="kit-flow__text">{ui.t('kit.workflows.at_most', { count: limits.transitions })}</p>
          {:else}
            <form class="kit-flow__add" method="POST" novalidate onsubmit={addTransition}>
              <Field label={ui.t('kit.workflows.transition_new')} name="{id}-transition" bind:value={transitionDraft} maxlength={limits.titleLength} autocomplete="off" />
              <Button type="submit">{ui.t('kit.workflows.transition_add')}</Button>
            </form>
          {/if}
        </section>
      </div>

      <section class="kit-flow__diagram" aria-labelledby="{id}-diagram">
        <svelte:element this={SubHeading} id="{id}-diagram">{ui.t('kit.workflows.diagram')}</svelte:element>
        <WorkflowDiagram definition={drawing.definition} locale={language} label={ui.t('kit.workflows.diagram')} transition={open?.[0] === 'transitions' ? (open[1] as number) : undefined} active={open?.[0] === 'states' ? wordOf(states[open[1] as number]?.key) : undefined} />
      </section>
    </div>

    <div class="kit-flow__bar" role="group" aria-label={ui.t('kit.workflows.bar')}>
      <div class="kit-flow__buttons">
        <Button tone={unsaved ? 'primary' : 'neutral'} aria-disabled={!unsaved || busy !== undefined || undefined} onclick={() => unsaved && void save()}>{ui.t('kit.workflows.save')}</Button>
        <Button tone={dirty || !canPublish ? 'neutral' : 'primary'} aria-haspopup="dialog" aria-disabled={!canPublish || busy !== undefined || undefined} onclick={() => void publish()}>{ui.t('kit.workflows.publish')}</Button>
        {#if dirty || hasDraft}
          <ConfirmDialog
            title={ui.t(hasDraft ? 'kit.workflows.discard_title' : 'kit.workflows.discard_changes_title')}
            description={ui.t(removesWorkflow ? 'kit.workflows.discard_text_workflow' : hasDraft ? 'kit.workflows.discard_text' : 'kit.workflows.discard_text_changes')}
            confirmLabel={ui.t('kit.workflows.discard')}
            tone="danger"
            item={confirmed}
            action={discard}
            onDone={() => void discarded()}
            onError={(error) => (isConflict(error) || isGone(error)) && void refused(error)}
            returnFocus={() => heading}
          >
            {#snippet trigger(props)}<Button {...props}>{ui.t('kit.workflows.discard')}</Button>{/snippet}
          </ConfirmDialog>
        {/if}
        {#if detail.workflow.version}<Button aria-haspopup="dialog" onclick={() => void openHistory()}>{ui.t('kit.workflows.versions')}</Button>{/if}
      </div>
      <Feedback status={busyText || status} />
    </div>
  {:else if status}
    <Feedback {status} />
  {/if}
</div>

{#if drawing && detail}
  {#if confirm}
    <ConfirmDialog bind:open={publishOpen} title={ui.t('kit.workflows.publish_title')} confirmLabel={ui.t('kit.workflows.publish')} confirmable client={own as unknown as CeremonyClient | undefined} action={sendPublication} onDone={(value) => void publicationDone(value)} onError={publicationRefused} returnFocus={() => heading} />
  {:else}
    <ConfirmDialog bind:open={publishOpen} title={ui.t('kit.workflows.publish_title')} description={ui.t('kit.workflows.publish_text')} confirmLabel={ui.t('kit.workflows.publish')} item={confirmed} action={() => sendPublication()} onDone={(value) => void publicationDone(value)} onError={publicationRefused} returnFocus={() => heading} />
  {/if}
  <Dialog bind:open={historyOpen} title={ui.t('kit.workflows.versions')} description={ui.t('kit.workflows.versions_text')} returnFocus={() => heading}>
    <div class="kit-flow__history">
      <Feedback error={history.error ? ui.errorMessage(history.error) : undefined} code={history.error ? traceOf(history.error) : undefined} />
      <DataTable
        columns={[
          { id: 'number', header: ui.t('kit.workflows.column_version'), rowHeader: true },
          { id: 'at', header: ui.t('kit.workflows.column_published') },
          { id: 'actions', header: '', srHeader: ui.t('kit.workflows.column_actions'), mobile: 'line' },
        ]}
        rows={history.versions ?? []}
        key={(row) => String(row.number)}
        loading={history.versions === undefined && !history.error}
        label={ui.t('kit.workflows.versions')}
      >
        {#snippet cell(row, column)}
          {#if column.id === 'number'}
            {row.number}{#if row.number === detail?.workflow.version?.number}<span class="kit-flow__meta">{ui.t('kit.workflows.in_force')}</span>{/if}
          {:else if column.id === 'at'}
            {instantText(row.at)}
          {:else}
            <Button small aria-label={ui.t('kit.workflows.version_look_label', { number: row.number })} aria-busy={history.reading === row.number || undefined} onclick={() => void look(row.number)}>{ui.t('kit.workflows.version_look')}</Button>
          {/if}
        {/snippet}
      </DataTable>
      {#if history.shown}
        <section aria-labelledby="{id}-version">
          <svelte:element this={SubHeading} id="{id}-version" tabindex="-1">{ui.t('kit.workflows.version_title', { number: history.shown.number })}</svelte:element>
          <WorkflowDiagram definition={history.shown.definition} locale={language} label={ui.t('kit.workflows.version_title', { number: history.shown.number })} list />
          <p class="kit-flow__text">{ui.t('kit.workflows.version_take_text')}</p>
          <div><Button onclick={takeVersion}>{ui.t('kit.workflows.version_take')}</Button></div>
        </section>
      {/if}
    </div>
    {#snippet footer()}<Button onclick={() => (historyOpen = false)}>{ui.t('kit.workflows.close')}</Button>{/snippet}
  </Dialog>
{/if}
<ConfirmDialog bind:open={leaveOpen} title={ui.t('kit.workflows.leave_title')} description={ui.t('kit.workflows.leave_text')} confirmLabel={ui.t('kit.workflows.leave')} tone="danger" action={() => ({ kind: picked.kind, variant: picked.kind === chosen.kind ? picked.variant : '' })} onDone={(next) => void choose(next as { kind: string; variant: string })} returnFocus={() => heading} />

<style>
  .kit-flow {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    min-width: 0;
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  h2,
  h3,
  h4,
  h5 {
    margin: 0;
    font-size: var(--kit-font-size-title);
    font-weight: var(--kit-font-weight-strong);
  }
  h2:focus-visible,
  h3:focus-visible,
  h4:focus-visible,
  h5:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  .kit-flow__text {
    margin: 0;
    color: var(--kit-color-text-muted);
  }
  .kit-flow__choose {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-3);
  }
  .kit-flow__choose :global(.kit-select),
  .kit-flow__lists :global(.kit-select) {
    min-width: 0;
    max-width: 100%;
  }
  .kit-flow__state {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
    margin: 0;
  }
  .kit-flow__mark {
    display: inline-block;
    padding: 0 var(--kit-space-2);
    border: var(--kit-border-width) solid var(--kit-color-border-control);
    border-radius: var(--kit-radius-small);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow__mark--strong {
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow__mark--problem {
    border-color: var(--kit-color-error);
    color: var(--kit-color-error);
  }
  .kit-flow__problems,
  .kit-flow__lists > section,
  .kit-flow__diagram,
  .kit-flow__history,
  .kit-flow__history section {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-3);
    min-width: 0;
  }
  .kit-flow__problems ul {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    max-height: 16rem;
    margin: 0;
    padding: 0;
    overflow: auto;
    list-style: none;
    overflow-wrap: anywhere;
  }
  .kit-flow__problems li {
    padding: var(--kit-space-1);
  }
  .kit-flow__problems :global(.kit-link-button) {
    text-align: start;
  }
  .kit-flow__layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--kit-space-5);
  }
  .kit-flow__lists {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-5);
    min-width: 0;
  }
  .kit-flow__list {
    display: flex;
    flex-direction: column;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .kit-flow__list > li {
    min-width: 0;
    padding-block: var(--kit-space-2);
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
  }
  .kit-flow__row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--kit-space-2) var(--kit-space-3);
  }
  .kit-flow__name {
    flex: 1 1 12rem;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  .kit-flow__meta {
    display: block;
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
  }
  .kit-flow__tools {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-flow__form {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-4);
    margin-block: var(--kit-space-3);
    padding: var(--kit-space-4);
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
  }
  .kit-flow__add {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-end;
    gap: var(--kit-space-2);
  }
  .kit-flow__add :global(.kit-field) {
    flex: 1 1 12rem;
    min-width: 0;
  }
  .kit-flow__error {
    display: block;
    margin: 0;
    color: var(--kit-color-error);
    font-size: var(--kit-font-size-small);
  }
  /* In reach from anywhere in a long list. What takes focus scrolls clear of it. */
  .kit-flow__bar {
    position: sticky;
    inset-block-end: 0;
    z-index: 1;
    padding-block: var(--kit-space-3);
    border-block-start: var(--kit-border-width) solid var(--kit-color-border-control);
    background: var(--kit-color-surface);
  }
  .kit-flow__bar :global(.kit-feedback__status) {
    margin-block-start: var(--kit-space-2);
  }
  .kit-flow__buttons {
    display: flex;
    flex-wrap: wrap;
    gap: var(--kit-space-2);
  }
  .kit-flow__layout :global(:is(a, button, input, select, textarea, [tabindex])) {
    scroll-margin-block: 2rem 10rem;
  }
  @media (max-height: 34rem) {
    .kit-flow__bar {
      position: static;
    }
  }
  @container (min-width: 64rem) {
    .kit-flow__layout {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    }
    .kit-flow__diagram {
      position: sticky;
      inset-block-start: var(--kit-space-3);
      align-self: start;
    }
  }
</style>
