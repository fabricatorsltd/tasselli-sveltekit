/** @internal Shared by the Kit's own packages, without a promise of stability. */

import type { WorkflowDefinition, WorkflowField, WorkflowKind, WorkflowProblem } from './workflows.js';

// Reading and changing the JSON of a workflow, for the editor. A draft can hold anything, so nothing here trusts its form,
// and a change copies what is on its path and leaves every other member as it was, also one this Kit does not know. The
// problems of a draft name their places by index, so whatever moves an entry moves its problems with it.

export type Path = readonly (string | number)[];

/** A problem with its place read from the JSON path. */
export interface PlacedProblem {
  code: string;
  max: number | null;
  path: Path;
}

/** What is on the screen: a definition, and the problems the server found in it that no edit has touched since. */
export interface Drawing {
  definition: WorkflowDefinition;
  problems: readonly PlacedProblem[];
}

// ---- reading -------------------------------------------------------------------------------------------------------

export const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
export const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
export const wordOf = (value: unknown): string => (typeof value === 'string' ? value : '');
const wordsOf = (value: unknown): string[] => listOf(value).filter((item) => typeof item === 'string');

/** The languages of the definition, each at its index. */
export const languagesOf = (definition: WorkflowDefinition): string[] => listOf(definition.languages).map(wordOf);
export const statesOf = (definition: WorkflowDefinition) => listOf(definition.states).map(objectOf);
export const transitionsOf = (definition: WorkflowDefinition) => listOf(definition.transitions).map(objectOf);

/** A text in a language, then in its parent (`it-CH`, then `it`), then the first one that says something. */
export function textIn(text: unknown, language: string | undefined): string {
  const texts = Object.entries(objectOf(text)).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim() !== '');
  for (let wanted = (language ?? '').toLowerCase(); wanted; wanted = wanted.slice(0, Math.max(wanted.lastIndexOf('-'), 0))) {
    const found = texts.find(([name]) => name.toLowerCase() === wanted);
    if (found) return found[1];
  }
  return texts[0]?.[1] ?? '';
}

/** The name of a state or transition of the definition, else its key. */
export const nameOf = (item: Record<string, unknown>, language: string | undefined): string => textIn(item.label, language) || wordOf(item.key);

export function valueAt(root: unknown, path: Path): unknown {
  let value = root;
  for (const step of path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, step)) return undefined;
    value = (value as Record<string | number, unknown>)[step];
  }
  return value;
}

// ---- paths ---------------------------------------------------------------------------------------------------------

const step = /\.([^.[\]]+)|\[(\d+)\]|\['(.*?)'\](?=\.|\[|$)/y;

/** `$.states[0].label['x y']` as its steps. What cannot be read ends the path: its start still leads to the place. */
export function parsePath(text: string): Path {
  const path: (string | number)[] = [];
  step.lastIndex = 1;
  for (let at = 1; at < text.length; at = step.lastIndex) {
    step.lastIndex = at;
    const match = step.exec(text);
    if (!match) break;
    path.push(match[2] === undefined ? (match[1] ?? match[3] ?? '') : Number(match[2]));
  }
  return path;
}

/**
 * The problems at their paths. The host calls an effect without its choice an invalid entry, and an empty value an invalid
 * one: for the person drawing, both are a control still to fill in.
 */
export function placed(problems: readonly WorkflowProblem[], definition: WorkflowDefinition): PlacedProblem[] {
  return problems.map(({ code, max, path: text }) => {
    const path = parsePath(text);
    const value = valueAt(definition, path);
    if (code === 'Workflows.Problem.InvalidEntry' && path.at(-2) === 'then') {
      const [member, ...others] = Object.entries(objectOf(value)).filter(([name]) => name !== 'parameters');
      if (member && others.length === 0 && (member[0] === 'action' || member[0] === 'webhook') && member[1] === '') return { code: 'Workflows.Problem.Missing', max, path: [...path, member[0]] };
    }
    const empty = value === '' || (Array.isArray(value) && value.length === 0);
    return { code: code === 'Workflows.Problem.InvalidValue' && empty ? 'Workflows.Problem.Missing' : code, max, path };
  });
}

const starts = (path: Path, start: Path) => start.length <= path.length && start.every((item, index) => item === path[index]);
export const samePath = (one: Path, other: Path) => one.length === other.length && starts(one, other);

/** The problems at a place and below it. */
export const problemsIn = (problems: readonly PlacedProblem[], path: Path) => problems.filter((problem) => starts(problem.path, path));

// Every place that has a control or a line of its own in the editor: `#` is an index, `L` the language of a text or the
// name of a parameter. A problem anywhere else belongs to the nearest place above it.
const effect = '(?:start|transitions/#)/then';
const places = new RegExp(
  `^(?:${[
    'languages(?:/#)?',
    'start/to',
    'states(?:/#(?:/key|/category|/label/[^/]*|/marks/#)?)?',
    'transitions(?:/#(?:/key|/to|/trigger|/from(?:/#)?|/who(?:/#)?|/label/[^/]*|/message/[^/]*|/override(?:/who(?:/#)?)?)?)?',
    'transitions/#/when(?:/(?:all|any)/#)*(?:/field|/is|/value(?:/#)?)?',
    `${effect}(?:/#(?:/webhook|/action|/mail/to|/notify/to(?:/#)?|/(?:mail|notify)/(?:title|text)/[^/]*|/parameters/[^/]*)?)?`,
  ].join('|')})$`,
);
const isText = /^(?:states\/#\/label|transitions\/#\/(?:label|message)|(?:start|transitions\/#)\/then\/#\/(?:mail|notify)\/(?:title|text))$/;
const shape = (path: Path) => path.map((item) => (typeof item === 'number' ? '#' : item.replaceAll('/', '_'))).join('/');

/** The place of the editor that shows a problem; empty for one of the whole definition. */
export function placeOf(path: Path, definition: WorkflowDefinition): Path {
  for (let place = path; place.length > 0; place = place.slice(0, -1)) {
    if (isText.test(shape(place))) return [...place, languagesOf(definition)[0] ?? ''];
    if (places.test(shape(place))) return place;
  }
  return [];
}

/** A place as one text, for an attribute. */
export const placeText = (path: Path) => JSON.stringify(path);

// ---- changing ------------------------------------------------------------------------------------------------------

/** The value with another one at the path; `undefined` takes the member away. A step through something else replaces it. */
export function withValue(root: unknown, path: Path, value: unknown): unknown {
  const [first, ...rest] = path;
  if (first === undefined) return value;
  if (typeof first === 'number') {
    const copy = [...listOf(root)];
    copy[first] = withValue(copy[first], rest, value);
    return copy;
  }
  const own = objectOf(root);
  const next = withValue(Object.hasOwn(own, first) ? own[first] : undefined, rest, value);
  if (next !== undefined) return { ...own, [first]: next };
  return Object.fromEntries(Object.entries(own).filter(([name]) => name !== first));
}

const change = (definition: WorkflowDefinition, path: Path, value: unknown) => withValue(definition, path, value) as WorkflowDefinition;

// What a change below an entry can settle on the entry itself: who may make a transition, a missing or a surplus member.
const settled = new Set(['NobodyCan', 'InvalidEntry', 'Missing', 'TooMany', 'TooDeep', 'Malformed'].map((name) => `Workflows.Problem.${name}`));

/** Puts a value at a path and drops the problems it may have settled: those there and below, and those of what holds it. */
export function edit(drawing: Drawing, path: Path, value: unknown): Drawing {
  return {
    definition: change(drawing.definition, path, value),
    problems: drawing.problems.filter((problem) => !starts(problem.path, path) && !(settled.has(problem.code) && starts(path, problem.path))),
  };
}

// Lists that a definition can go without. An empty one of the others stays, so that the server says it is missing.
const optionalLists = new Set<string | number | undefined>(['who', 'marks', 'then']);
const isOptional = (list: Path) => optionalLists.has(list.at(-1)) && list.at(-2) !== 'override';

/** Takes an entry out of a list. The entries after it move up, and their problems with them. */
export function removeItem(drawing: Drawing, list: Path, index: number): Drawing {
  const left = listOf(valueAt(drawing.definition, list)).filter((_, at) => at !== index);
  const own = [...list, index];
  return {
    definition: change(drawing.definition, list, left.length === 0 && isOptional(list) ? undefined : left),
    problems: drawing.problems
      .filter((problem) => !starts(problem.path, own) && !(settled.has(problem.code) && samePath(problem.path, list)))
      .map((problem) => moved(problem, list, (at) => (at > index ? at - 1 : at))),
  };
}

/** Moves an entry of a list to another place in it, with its problems. */
export function moveItem(drawing: Drawing, list: Path, from: number, to: number): Drawing {
  const items = [...listOf(valueAt(drawing.definition, list))];
  if (from === to || from < 0 || to < 0 || from >= items.length || to >= items.length) return drawing;
  items.splice(to, 0, ...items.splice(from, 1));
  return {
    definition: change(drawing.definition, list, items),
    problems: drawing.problems.map((problem) => moved(problem, list, (at) => (at === from ? to : from < to ? (at > from && at <= to ? at - 1 : at) : at >= to && at < from ? at + 1 : at))),
  };
}

function moved(problem: PlacedProblem, list: Path, place: (index: number) => number): PlacedProblem {
  const index = problem.path[list.length];
  if (typeof index !== 'number' || !starts(problem.path, list)) return problem;
  return { ...problem, path: [...list, place(index), ...problem.path.slice(list.length + 1)] };
}

/** Adds an entry at the end of a list. */
export const addItem = (drawing: Drawing, list: Path, value: unknown): Drawing => edit(drawing, [...list, listOf(valueAt(drawing.definition, list)).length], value);

/** Writes a text in one language. An empty one is taken away; the first language stays, empty, unless the whole text is optional and says nothing. */
export function editText(drawing: Drawing, path: Path, language: string, text: string, optional = false): Drawing {
  const isFirst = language === languagesOf(drawing.definition)[0];
  const next = edit(drawing, [...path, language], text.trim() === '' && !isFirst ? undefined : text);
  const rest = Object.values(objectOf(valueAt(next.definition, path)));
  return optional && rest.every((item) => typeof item === 'string' && item.trim() === '') ? edit(next, path, undefined) : next;
}

// ---- languages -----------------------------------------------------------------------------------------------------

function textPlaces(definition: WorkflowDefinition): Path[] {
  const effects = (list: Path): Path[] =>
    listOf(valueAt(definition, list)).flatMap((_, index) => ['notify', 'mail'].flatMap((name) => ['title', 'text'].map((member) => [...list, index, name, member])));
  return [
    ...effects(['start', 'then']),
    ...statesOf(definition).map((_, index): Path => ['states', index, 'label']),
    ...transitionsOf(definition).flatMap((_, index): Path[] => [['transitions', index, 'label'], ['transitions', index, 'message'], ...effects(['transitions', index, 'then'])]),
  ];
}

/** How many texts are written in a language. */
export const textsIn = (definition: WorkflowDefinition, language: string) => textPlaces(definition).filter((path) => wordOf(valueAt(definition, [...path, language])).trim() !== '').length;

/** Takes a language away with every text in it. A text that had no other language is gone, and the server says so. */
export function removeLanguage(drawing: Drawing, index: number): Drawing {
  const language = languagesOf(drawing.definition)[index]!;
  let next = removeItem(drawing, ['languages'], index);
  // A language given twice leaves the texts to the other one.
  if (languagesOf(next.definition).includes(language)) return next;
  for (const path of textPlaces(next.definition)) {
    if (valueAt(next.definition, [...path, language]) === undefined) continue;
    next = edit(next, [...path, language], undefined);
    if (path.at(-1) === 'message' && Object.keys(objectOf(valueAt(next.definition, path))).length === 0) next = edit(next, path, undefined);
  }
  return next;
}

// ---- states --------------------------------------------------------------------------------------------------------

const keyForm = /^[A-Za-z0-9_-]{1,64}$/;
export const isKey = (key: string) => keyForm.test(key);

/** A key made from a name, not yet taken: for states upper and lower case are the same. */
export function keyFrom(name: string, taken: readonly string[], fallback: string): string {
  const used = new Set(taken.map((key) => key.toLowerCase()));
  const base = name.normalize('NFKD').replaceAll(/\p{M}/gu, '').toLowerCase().replaceAll(/[^a-z0-9]+/g, '-').slice(0, 56).replaceAll(/^-+|-+$/g, '');
  if (base && !used.has(base)) return base;
  for (let number = base ? 2 : 1; ; number += 1) {
    const key = `${base || fallback}-${number}`;
    if (!used.has(key)) return key;
  }
}

/** Gives a state another key, also where the start and the transitions name it. */
export function renameState(drawing: Drawing, index: number, key: string): Drawing {
  const before = wordOf(valueAt(drawing.definition, ['states', index, 'key']));
  let next = edit(drawing, ['states', index, 'key'], key);
  // Without a key, or with one that another state has too, nobody can tell what the names mean.
  if (!before || statesOf(next.definition).some((state) => state.key === before)) return next;
  if (valueAt(next.definition, ['start', 'to']) === before) next = edit(next, ['start', 'to'], key);
  transitionsOf(drawing.definition).forEach((transition, at) => {
    if (transition.to === before) next = edit(next, ['transitions', at, 'to'], key);
    listOf(transition.from).forEach((from, place) => {
      if (from === before) next = edit(next, ['transitions', at, 'from', place], key);
    });
  });
  return next;
}

/** Takes a state away. Transitions no longer start from it, and what led to it asks for another state. */
export function removeState(drawing: Drawing, index: number): Drawing {
  const key = wordOf(valueAt(drawing.definition, ['states', index, 'key']));
  let next = removeItem(drawing, ['states'], index);
  if (!key || statesOf(next.definition).some((state) => state.key === key)) return next;
  if (valueAt(next.definition, ['start', 'to']) === key) next = edit(next, ['start', 'to'], undefined);
  transitionsOf(next.definition).forEach((transition, at) => {
    if (transition.to === key) next = edit(next, ['transitions', at, 'to'], undefined);
    next = withoutFrom(next, at, key);
  });
  return next;
}

function withoutFrom(drawing: Drawing, transition: number, key: string): Drawing {
  const list: Path = ['transitions', transition, 'from'];
  let next = drawing;
  for (let at = listOf(valueAt(next.definition, list)).lastIndexOf(key); at >= 0; at = listOf(valueAt(next.definition, list)).lastIndexOf(key)) next = removeItem(next, list, at);
  return next;
}

/** Where a transition leads. It never starts from there. */
export const leadTo = (drawing: Drawing, transition: number, key: string): Drawing => withoutFrom(edit(drawing, ['transitions', transition, 'to'], key), transition, key);

/** The published states that the definition lacks. Entities are in them, so publishing needs them back, retired. */
export function missingStates(definition: WorkflowDefinition, published: WorkflowDefinition | undefined): Record<string, unknown>[] {
  const own = new Set(statesOf(definition).map((state) => state.key));
  return statesOf(published ?? {}).filter((state) => typeof state.key === 'string' && !own.has(state.key));
}

/** The definition with the published states it lacks, retired: an earlier version on its way into the draft. */
export function withPublishedStates(definition: WorkflowDefinition, published: WorkflowDefinition | undefined): WorkflowDefinition {
  const missing = missingStates(definition, published);
  return missing.length === 0 ? definition : { ...definition, states: [...listOf(definition.states), ...missing.map((state) => ({ ...state, retired: true }))] };
}

// ---- conditions ----------------------------------------------------------------------------------------------------

export type ValueForm = 'none' | 'text' | 'number' | 'date' | 'days' | 'instant' | 'duration' | 'options' | 'unknown';

const withoutValue = new Set(['empty', 'not-empty', 'yes', 'no', 'actor', 'not-actor']);

/** The control that takes the value of a condition. */
export function valueForm(field: WorkflowField | undefined, operator: string): ValueForm {
  if (withoutValue.has(operator)) return 'none';
  if (!field || !field.operators.includes(operator)) return 'unknown';
  const spans = operator === 'older-than' || operator === 'within';
  switch (field.type) {
    case 'text':
    case 'number':
      return field.type;
    case 'date':
      return spans ? 'days' : 'date';
    case 'instant':
      return spans ? 'duration' : 'instant';
    case 'choice':
    case 'choices':
      return 'options';
    default:
      return 'unknown';
  }
}

/** Names another field in a condition. The operator stays when the field has it, and the value when it still has the same form. */
export function chooseField(drawing: Drawing, path: Path, field: WorkflowField, fields: readonly WorkflowField[]): Drawing {
  const condition = objectOf(valueAt(drawing.definition, path));
  const operator = field.operators.includes(wordOf(condition.is)) ? wordOf(condition.is) : field.operators.includes('not-empty') ? 'not-empty' : (field.operators[0] ?? '');
  const before = valueForm(fields.find((item) => item.key === condition.field), wordOf(condition.is));
  const after = valueForm(field, operator);
  let next = edit(edit(drawing, [...path, 'field'], field.key), [...path, 'is'], operator);
  // The options of one field are not those of another.
  if (before !== after || after === 'options') next = edit(next, [...path, 'value'], undefined);
  return next;
}

export function chooseOperator(drawing: Drawing, path: Path, operator: string, field: WorkflowField | undefined): Drawing {
  const before = valueForm(field, wordOf(valueAt(drawing.definition, [...path, 'is'])));
  const next = edit(drawing, [...path, 'is'], operator);
  return before === valueForm(field, operator) ? next : edit(next, [...path, 'value'], undefined);
}

/** Takes away who may pass the conditions of a transition. Without them it needs neither conditions nor who may make it, so what was missing there only for them is settled. */
export function removeOverride(drawing: Drawing, transition: Path): Drawing {
  const next = edit(drawing, [...transition, 'override'], undefined);
  const needed = ['who', 'when'].map((name): Path => [...transition, name]).filter((path) => valueAt(next.definition, path) !== null);
  return { ...next, problems: next.problems.filter((problem) => problem.code !== 'Workflows.Problem.Missing' || !needed.some((path) => samePath(problem.path, path))) };
}

/** Takes a condition or a group away, and each group that is left with nothing in it. Who may pass the conditions goes with the last one. */
export function removeRule(drawing: Drawing, path: Path): Drawing {
  const index = path.at(-1);
  if (typeof index !== 'number') return removeOverride(edit(drawing, path, undefined), path.slice(0, -1));
  const list = path.slice(0, -1);
  if (listOf(valueAt(drawing.definition, list)).length <= 1) return removeRule(drawing, list.slice(0, -1));
  return removeItem(drawing, list, index);
}

/** A group asks for all of its conditions, or for any. The member changes its name and keeps what it holds. */
export function chooseGroup(drawing: Drawing, path: Path, name: 'all' | 'any'): Drawing {
  const other = name === 'all' ? 'any' : 'all';
  const group = objectOf(valueAt(drawing.definition, path));
  if (!Object.hasOwn(group, other)) return drawing;
  const at = path.length;
  return {
    definition: change(drawing.definition, path, Object.fromEntries(Object.entries(group).map(([member, value]) => [member === other ? name : member, value]))),
    problems: drawing.problems.map((problem) => (starts(problem.path, [...path, other]) ? { ...problem, path: [...path, name, ...problem.path.slice(at + 1)] } : problem)),
  };
}

/** The number of conditions below a rule, without the groups. */
export function countConditions(rule: unknown): number {
  const { all, any } = objectOf(rule);
  const items = Array.isArray(all) ? all : Array.isArray(any) ? any : undefined;
  return items ? items.reduce<number>((sum, item) => sum + countConditions(item), 0) : rule === undefined ? 0 : 1;
}

const minutesOf = { W: 7 * 24 * 60, D: 24 * 60, H: 60, M: 1 } as const;
export type DurationUnit = keyof typeof minutesOf;

/**
 * A duration as an amount and a unit: `PT24H` stays 24 hours, as somebody wrote it. One of several parts is given in the
 * largest unit that holds it whole. Undefined for what is no duration in these units.
 */
export function readDuration(value: unknown): { amount: number; unit: DurationUnit } | undefined {
  const single = /^P(?:(\d+)([WD])|T(\d+)([HM]))$/.exec(wordOf(value));
  if (single) return { amount: Number(single[1] ?? single[3]), unit: (single[2] ?? single[4]) as DurationUnit };
  const match = /^P(?=[0-9T])(?:(\d{1,6})W)?(?:(\d{1,6})D)?(?:T(?=\d)(?:(\d{1,6})H)?(?:(\d{1,8})M)?)?$/.exec(wordOf(value));
  if (!match) return undefined;
  const minutes = (['W', 'D', 'H', 'M'] as const).reduce((sum, unit, index) => sum + Number(match[index + 1] ?? 0) * minutesOf[unit], 0);
  if (minutes === 0) return { amount: 0, unit: 'D' };
  // Two weeks are 14 days, as people say it: weeks only where they were written.
  const unit = (match[1] ? (['W', 'D', 'H', 'M'] as const) : (['D', 'H', 'M'] as const)).find((item) => minutes % minutesOf[item] === 0)!;
  return { amount: minutes / minutesOf[unit], unit };
}

export const writeDuration = (amount: number, unit: DurationUnit) => (unit === 'H' || unit === 'M' ? `PT${amount}${unit}` : `P${amount}${unit}`);

// ---- what a kind offers --------------------------------------------------------------------------------------------

export type EffectType = 'notify' | 'mail' | 'webhook' | 'action';

/** What can be added to a transition, or to the start: only what the host has, with someone or something to choose. */
export function offeredEffects(kind: WorkflowKind): EffectType[] {
  const offered: EffectType[] = [];
  if (kind.notifications && (kind.roles.length > 0 || kind.fields.some((field) => field.type === 'person'))) offered.push('notify');
  if (kind.mail && kind.fields.some((field) => field.type === 'address')) offered.push('mail');
  if (kind.webhooks.length > 0) offered.push('webhook');
  if (kind.actions.length > 0) offered.push('action');
  return offered;
}

/** What an entry of `then` does; undefined for one that says nothing this Kit knows. */
export const effectType = (value: unknown): EffectType | undefined => (['notify', 'mail', 'webhook', 'action'] as const).find((name) => Object.hasOwn(objectOf(value), name));

export function newEffect(type: EffectType, kind: WorkflowKind): Record<string, unknown> {
  if (type === 'webhook') return { webhook: kind.webhooks.length === 1 ? kind.webhooks[0] : '' };
  if (type === 'action') return { action: kind.actions.length === 1 ? kind.actions[0]!.key : '' };
  const addresses = kind.fields.filter((field) => field.type === 'address');
  return { [type]: { ...(type === 'notify' ? { to: [] } : { to: addresses.length === 1 ? addresses[0]!.key : '' }), title: {}, text: {} } };
}

/** The names a text can hold between braces. At the start there is no state to come from. */
export const placeholders = (kind: WorkflowKind, atStart: boolean): string[] => [...kind.fields.filter((field) => field.texts).map((field) => field.key), ...(atStart ? [] : ['move.from']), 'move.to'];

/** The size the server counts, in bytes. */
export const sizeOf = (definition: WorkflowDefinition) => new TextEncoder().encode(JSON.stringify(definition)).byteLength;

/** `from`, which is `"*"` for every state but the destination. */
export const startsAnywhere = (transition: Record<string, unknown>) => transition.from === '*';
export const fromOf = (transition: Record<string, unknown>) => wordsOf(transition.from);
