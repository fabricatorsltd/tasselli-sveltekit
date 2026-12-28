import { describe, expect, it } from 'vitest';
import type { Workflows } from '@tasselli/sveltekit-bff/workflows';
import type * as Bff from '@tasselli/sveltekit-bff/workflows';
import {
  addItem,
  chooseField,
  chooseGroup,
  chooseOperator,
  countConditions,
  edit,
  editText,
  keyFrom,
  leadTo,
  missingStates,
  moveItem,
  newEffect,
  offeredEffects,
  parsePath,
  placed,
  placeholders,
  placeOf,
  readDuration,
  removeItem,
  removeLanguage,
  removeOverride,
  removeRule,
  removeState,
  renameState,
  textIn,
  textsIn,
  valueAt,
  valueForm,
  withPublishedStates,
  writeDuration,
  type Drawing,
} from './workflow-definition.js';
import en from './messages/en.json' with { type: 'json' };
import it_ from './messages/it.json' with { type: 'json' };
import { layoutWorkflow, wrapName } from './workflow-diagram.js';
import { readWorkflowView, workflowApi, type WorkflowApi, type WorkflowDetail, type WorkflowField, type WorkflowKind } from './workflows.js';

const definition = () => ({
  languages: ['en', 'it'],
  start: { to: 'new', then: [{ notify: { to: [{ role: 'lead' }], title: { en: 'New: {subject}', it: 'Nuovo: {subject}' }, text: { en: 'Look' } } }] },
  states: [
    { key: 'new', label: { en: 'New', it: 'Nuovo' }, category: 'to-do', colour: '#fff' },
    { key: 'waiting', label: { en: 'Waiting' }, category: 'in-progress' },
    { key: 'closed', label: { en: 'Closed', it: 'Chiuso' }, category: 'done', marks: ['won'] },
  ],
  transitions: [
    {
      key: 'close',
      from: ['new', 'waiting'],
      to: 'closed',
      label: { en: 'Close', it: 'Chiudi' },
      who: [{ permission: 'close' }, { person: 'assignee' }],
      when: { all: [{ field: 'resolution', is: 'not-empty' }, { any: [{ field: 'open-tasks', is: 'equal', value: 0, later: true }] }] },
      message: { it: 'Scrivi una soluzione.' },
      then: [{ mail: { to: 'requester', title: { en: 'Closed' }, text: { en: 'Done', it: 'Fatto' } } }, { action: 'stop' }],
      later: { kept: [1, null] },
    },
    { key: 'reopen', from: '*', to: 'new', label: { en: 'Reopen' }, trigger: 'answered' },
  ],
  later: 'kept',
});
const drawing = (...paths: string[]): Drawing => ({ definition: definition(), problems: placed(paths.map((path) => ({ code: 'Workflows.Problem.UnknownRole', path, max: null })), definition()) });
const paths = (value: Drawing) => value.problems.map((problem) => problem.path.join('/'));

const field = (key: string, type: WorkflowField['type'], operators: string[], texts = true): WorkflowField => ({ key, label: { und: key }, type, options: [], operators: ['empty', 'not-empty', ...operators], texts });
const fields = [
  field('subject', 'text', ['equal', 'contains']),
  field('open-tasks', 'number', ['equal', 'less']),
  field('priority', 'choice', ['one-of', 'none-of']),
  field('area', 'choice', ['one-of', 'none-of']),
  field('due', 'date', ['before', 'older-than']),
  field('answered', 'instant', ['before', 'within']),
  field('assignee', 'person', ['actor', 'not-actor'], false),
];
const kind = (more: Partial<WorkflowKind> = {}): WorkflowKind => ({ key: 'ticket', languages: [], variants: [], fields, permissions: [], roles: [], marks: [], triggers: [], actions: [], webhooks: [], notifications: false, mail: false, startEffects: false, overrides: false, maximumWorkflows: 64, ...more });

describe('the types', () => {
  it('are the shapes the BFF answers, and every handler has its call', () => {
    const detail: WorkflowDetail | undefined = undefined as Bff.WorkflowDetail | undefined;
    const one: WorkflowKind | undefined = undefined as Bff.WorkflowKind | undefined;
    const calls: (keyof WorkflowApi)[] = [] as (keyof Workflows)[];
    const handlers: (keyof Workflows)[] = [] as (keyof WorkflowApi)[];
    expect([detail, one, ...calls, ...handlers]).toEqual([undefined, undefined]);
  });
});

describe('the calls', () => {
  it('name the route, the scope and the revision', async () => {
    const sent: unknown[] = [];
    const client = {
      get: async (path: string) => (sent.push(path), {} as never),
      operation: async (path: string, body: unknown, options: unknown) => void sent.push([path, body, options]),
    };
    const api = workflowApi(client, { scope: 'company:42', apiBase: '/bff' });
    await api.kinds('bug');
    await api.kinds();
    await api.version('a', 2);
    await api.saveDraft('a', 3, { x: 1 });
    await api.discardDraft('a', 4);
    await api.publish('a', 5, { confirmable: true });
    await workflowApi(client).list();
    expect(sent).toEqual([
      '/bff/workflows/kinds?scope=company%3A42&variant=bug',
      '/bff/workflows/kinds?scope=company%3A42',
      '/bff/workflows/a/versions/2?scope=company%3A42',
      ['/workflows/a/draft?scope=company%3A42', { revision: 3, definition: { x: 1 } }, { method: 'PUT' }],
      ['/workflows/a/draft?scope=company%3A42&revision=4', undefined, { method: 'DELETE' }],
      ['/workflows/a/publish?scope=company%3A42', { revision: 5 }, { method: 'POST', confirmable: true }],
      '/api/workflows',
    ]);
  });
});

describe('the view of an entity', () => {
  const state = (category: unknown) => ({ key: 'new', label: 'New', category, marks: [], retired: false });
  it('reads the category as the number or the name of the enum', () => {
    const read = (category: unknown) => readWorkflowView({ state: state(category), transitions: [] }).state.category;
    expect([0, 1, 2, 'ToDo', 'inProgress', 'Done', 'to-do', 'in-progress'].map(read)).toEqual(['to-do', 'in-progress', 'done', 'to-do', 'in-progress', 'done', 'to-do', 'in-progress']);
  });
  it('gives a transition its key as name and refuses another shape', () => {
    const view = readWorkflowView({ state: state(0), transitions: [{ key: 'close', label: '', to: state(2), allowed: 'yes', message: ' ' }] });
    expect(view.transitions[0]).toMatchObject({ key: 'close', label: 'close', allowed: false, message: null });
    expect(() => readWorkflowView({ state: state(0) })).toThrow(TypeError);
    expect(() => readWorkflowView({ state: null, transitions: [] })).toThrow(TypeError);
  });
  it('lets the conditions be passed only where the host says so for a transition that is not allowed', () => {
    const read = (more: object) => readWorkflowView({ state: state(0), transitions: [{ key: 'close', label: 'Close', to: state(2), allowed: false, message: null, ...more }] }).transitions[0]!.canOverride;
    expect([{ canOverride: true }, {}, { canOverride: 'true' }, { canOverride: 1 }, { canOverride: true, allowed: true }].map(read)).toEqual([true, false, false, false, false]);
  });
});

describe('who may pass the conditions', () => {
  const passed = (...where: string[]): Drawing => {
    const before = drawing(...where);
    return { ...before, definition: edit(before, ['transitions', 0, 'override'], { who: [{ role: 'lead' }] }).definition };
  };

  it('goes away with the last condition in one change, with its problems', () => {
    const before = passed('$.transitions[0].override.who[0]', '$.transitions[1].trigger');
    const one = removeRule(before, ['transitions', 0, 'when', 'all', 0]);
    expect(valueAt(one.definition, ['transitions', 0, 'override'])).toEqual({ who: [{ role: 'lead' }] });
    const none = removeRule(one, ['transitions', 0, 'when', 'all', 0, 'any', 0]);
    expect(valueAt(none.definition, ['transitions', 0])).not.toHaveProperty('when');
    expect(valueAt(none.definition, ['transitions', 0])).not.toHaveProperty('override');
    expect(paths(none)).toEqual(['transitions/1/trigger']);
    // The drawing before still has both.
    expect(valueAt(one.definition, ['transitions', 0])).toMatchObject({ when: {}, override: {} });
  });

  it('takes along what was missing only for it, and nothing else', () => {
    const missing = (transition: object) => {
      const definition = { transitions: [{ key: 'a', override: { who: [{ role: 'lead' }] }, ...transition }, {}] };
      const problems = ['[0].who', '[0].when', '[0].to', '[1].who'].map((path) => ({ code: 'Workflows.Problem.Missing', path: `$.transitions${path}`, max: null }));
      return paths(removeOverride({ definition, problems: placed(problems, definition) }, ['transitions', 0]));
    };
    expect(missing({})).toEqual(['transitions/0/to', 'transitions/1/who']);
    // A null is refused with or without it.
    expect(missing({ when: null })).toEqual(['transitions/0/when', 'transitions/0/to', 'transitions/1/who']);
  });

  it('stays as an empty list, so that the host says it is missing', () => {
    expect(valueAt(removeItem(passed(), ['transitions', 0, 'override', 'who'], 0).definition, ['transitions', 0, 'override'])).toEqual({ who: [] });
  });

  it('shows a problem at its own place', () => {
    const place = (path: string) => placeOf(parsePath(path), definition()).join('/');
    expect(['$.transitions[0].override', '$.transitions[0].override.who', '$.transitions[0].override.who[1]', '$.transitions[0].override.who[1].role', '$.transitions[0].override.later'].map(place)).toEqual([
      'transitions/0/override',
      'transitions/0/override/who',
      'transitions/0/override/who/1',
      'transitions/0/override/who/1',
      'transitions/0/override',
    ]);
  });
});

describe('a definition', () => {
  it('keeps every member it does not know through an edit, and leaves the one before untouched', () => {
    const before = drawing();
    let next = edit(before, ['transitions', 0, 'when', 'all', 1, 'any', 0, 'value'], 4);
    next = editText(next, ['states', 0, 'label'], 'en', 'Fresh');
    next = chooseGroup(next, ['transitions', 0, 'when'], 'any');
    next = moveItem(next, ['states'], 0, 2);
    expect(before.definition).toEqual(definition());
    expect(next.definition.later).toBe('kept');
    expect(valueAt(next.definition, ['states', 2])).toEqual({ key: 'new', label: { en: 'Fresh', it: 'Nuovo' }, category: 'to-do', colour: '#fff' });
    expect(valueAt(next.definition, ['transitions', 0])).toMatchObject({ later: { kept: [1, null] }, when: { any: [{ field: 'resolution' }, { any: [{ value: 4, later: true }] }] } });
  });

  it('is read whatever it holds', () => {
    for (const broken of [{}, { states: null, transitions: 'x', languages: {} }, { states: [null, 3, { key: 1 }], transitions: [null, { from: 7, to: [] }], start: null }]) {
      expect(() => layoutWorkflow(broken, 'en')).not.toThrow();
      expect(() => removeState(edit({ definition: broken, problems: [] }, ['states', 0, 'key'], 'a'), 0)).not.toThrow();
    }
    expect(edit({ definition: { states: 'x' }, problems: [] }, ['states', 0, 'key'], 'a').definition).toEqual({ states: [{ key: 'a' }] });
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    expect(Object.keys(edit({ definition: JSON.parse('{"__proto__":{"polluted":1}}'), problems: [] }, ['a'], 1).definition)).toEqual(['__proto__', 'a']);
  });

  it('takes away a cleared text, but keeps the first language and an empty optional text goes whole', () => {
    expect(valueAt(editText(drawing(), ['states', 0, 'label'], 'it', ' ').definition, ['states', 0, 'label'])).toEqual({ en: 'New' });
    expect(valueAt(editText(drawing(), ['states', 0, 'label'], 'en', '').definition, ['states', 0, 'label'])).toEqual({ en: '', it: 'Nuovo' });
    expect(valueAt(editText(drawing(), ['transitions', 0, 'message'], 'it', '', true).definition, ['transitions', 0])).not.toHaveProperty('message');
  });

  it('reads a text in the language, its parent, then the first', () => {
    expect([textIn({ en: 'A', it: 'B' }, 'it-CH'), textIn({ en: 'A' }, 'fr'), textIn({ und: 'U' }, 'it'), textIn({ en: ' ', it: 'B' }, 'en'), textIn(null, 'en')]).toEqual(['B', 'A', 'U', 'B', '']);
  });

  it('drops a language with its texts', () => {
    expect(textsIn(definition(), 'it')).toBe(6);
    const next = removeLanguage(drawing(), 1);
    expect(JSON.stringify(next.definition)).not.toContain('"it"');
    expect(valueAt(next.definition, ['transitions', 0])).not.toHaveProperty('message');
    const twice = removeLanguage(edit(drawing(), ['languages', 2], 'it'), 2);
    expect(textsIn(twice.definition, 'it')).toBe(6);
  });
});

describe('states', () => {
  it('get a key from their name that nobody has', () => {
    expect([keyFrom('Città è pronta!', [], 'state'), keyFrom('New', ['NEW'], 'state'), keyFrom('待機', ['state-1'], 'state'), keyFrom('x'.repeat(90), [], 'state').length]).toEqual(['citta-e-pronta', 'new-2', 'state-2', 56]);
  });

  it('take their new key along to the start and the transitions', () => {
    const next = renameState(drawing(), 0, 'fresh').definition;
    expect([valueAt(next, ['start', 'to']), valueAt(next, ['transitions', 0, 'from']), valueAt(next, ['transitions', 1, 'to'])]).toEqual(['fresh', ['fresh', 'waiting'], 'fresh']);
    const twins = edit(drawing(), ['states', 1, 'key'], 'new');
    expect(valueAt(renameState(twins, 1, 'other').definition, ['start', 'to'])).toBe('new');
  });

  it('leave nothing behind that names them', () => {
    const next = removeState(drawing('$.states[2].marks[0]', '$.transitions[0].from[1]'), 0);
    expect(valueAt(next.definition, ['start'])).not.toHaveProperty('to');
    expect(valueAt(next.definition, ['transitions', 0, 'from'])).toEqual(['waiting']);
    expect(valueAt(next.definition, ['transitions', 1])).not.toHaveProperty('to');
    expect(paths(next)).toEqual(['states/1/marks/0', 'transitions/0/from/0']);
  });

  it('come back retired when an earlier version lacks them', () => {
    const old = { ...definition(), states: definition().states.slice(0, 1) };
    expect(missingStates(old, definition()).map((state) => state.key)).toEqual(['waiting', 'closed']);
    const next = withPublishedStates(old, definition());
    expect((next.states as { key: string; retired?: boolean }[]).map((state) => [state.key, state.retired])).toEqual([['new', undefined], ['waiting', true], ['closed', true]]);
    expect(next).toMatchObject({ later: 'kept', transitions: definition().transitions });
    expect(withPublishedStates(definition(), undefined)).toEqual(definition());
  });

  it('are never both start and end of a transition', () => {
    expect(valueAt(leadTo(drawing(), 0, 'waiting').definition, ['transitions', 0])).toMatchObject({ to: 'waiting', from: ['new'] });
  });
});

describe('problems', () => {
  it('read the paths of the server, and a path cut short leads to its start', () => {
    expect(parsePath("$.transitions[10].then[0].mail.title.pt-BR")).toEqual(['transitions', 10, 'then', 0, 'mail', 'title', 'pt-BR']);
    expect(parsePath("$.states[0].label['a.b']")).toEqual(['states', 0, 'label', 'a.b']);
    expect(parsePath("$.states[0].label['it's'].x")).toEqual(['states', 0, 'label', "it's", 'x']);
    expect([parsePath('$'), parsePath(''), parsePath("$.states[0].label['a")]).toEqual([[], [], ['states', 0, 'label']]);
  });

  it.each([
    ['$.start.to', 'start/to'],
    ['$.states[1].label', 'states/1/label/en'],
    ['$.states[1].label.fr', 'states/1/label/fr'],
    ['$.states[1].colour', 'states/1'],
    ['$.states[1].marks[0]', 'states/1/marks/0'],
    ['$.transitions[0].who[1].person', 'transitions/0/who/1'],
    ['$.transitions[0].from[1]', 'transitions/0/from/1'],
    ['$.transitions[0].when.all[1].any', 'transitions/0/when/all/1'],
    ['$.transitions[0].when.all[1].any[0].value[3]', 'transitions/0/when/all/1/any/0/value/3'],
    ['$.transitions[0].then[0].mail.title', 'transitions/0/then/0/mail/title/en'],
    ['$.transitions[0].then[0].notify.to[2].role', 'transitions/0/then/0/notify/to/2'],
    ['$.transitions[0].then[1].parameters.team', 'transitions/0/then/1/parameters/team'],
    ['$.start.then[0].notify', 'start/then/0'],
    ['$.start.then', 'start/then'],
    ['$.later', ''],
    ['$', ''],
  ])('are shown at the nearest place of the editor: %s', (path, place) => {
    expect(placeOf(parsePath(path), definition()).join('/')).toBe(place);
  });

  it('of a choice not made yet are at its control, as something to fill in', () => {
    const read = (code: string, path: string, item: Record<string, unknown>) =>
      placed([{ code: `Workflows.Problem.${code}`, path, max: null }], { transitions: [{ then: [item], when: { all: [item] } }] }).map((problem) => `${problem.code.slice(18)} ${problem.path.slice(2).join('/')}`)[0];
    const effect = '$.transitions[0].then[0]';
    expect(read('InvalidEntry', effect, { action: '' })).toBe('Missing then/0/action');
    expect(read('InvalidEntry', effect, { action: '', parameters: {} })).toBe('Missing then/0/action');
    expect(read('InvalidEntry', effect, { webhook: '' })).toBe('Missing then/0/webhook');
    for (const other of [{}, { action: '', webhook: '' }, { action: '', later: 1 }, { action: 'close' }, { later: '' }]) expect(read('InvalidEntry', effect, other)).toBe('InvalidEntry then/0');
    const value = '$.transitions[0].when.all[0].value';
    expect(read('InvalidValue', value, { field: 'due', is: 'on', value: '' })).toBe('Missing when/all/0/value');
    expect(read('InvalidValue', value, { field: 'priority', is: 'one-of', value: [] })).toBe('Missing when/all/0/value');
    expect(read('InvalidValue', value, { field: 'open-tasks', is: 'less', value: 'a' })).toBe('InvalidValue when/all/0/value');
  });

  it('follow their entry when it moves, and go with it when it goes', () => {
    const start = drawing('$.states[0].key', '$.states[1].key', '$.states[2].key', '$.states', '$.transitions[0].to');
    expect(paths(moveItem(start, ['states'], 0, 2))).toEqual(['states/2/key', 'states/0/key', 'states/1/key', 'states', 'transitions/0/to']);
    expect(paths(moveItem(start, ['states'], 2, 0))).toEqual(['states/1/key', 'states/2/key', 'states/0/key', 'states', 'transitions/0/to']);
    expect(paths(removeItem(start, ['states'], 1))).toEqual(['states/0/key', 'states/1/key', 'states', 'transitions/0/to']);
    expect(moveItem(start, ['states'], 0, 3)).toBe(start);
  });

  it('go with what settles them', () => {
    const start: Drawing = {
      definition: definition(),
      problems: placed([
        { code: 'Workflows.Problem.NobodyCan', path: '$.transitions[1]', max: null },
        { code: 'Workflows.Problem.RemovedState', path: '$.states', max: null },
        { code: 'Workflows.Problem.TooLong', path: '$.states[0].label.en', max: 160 },
        { code: 'Workflows.Problem.TooLong', path: '$.states[0].label.it', max: 160 },
      ], definition()),
    };
    expect(paths(addItem(start, ['transitions', 1, 'who'], { everyone: true }))).toEqual(['states', 'states/0/label/en', 'states/0/label/it']);
    expect(paths(editText(start, ['states', 0, 'label'], 'en', 'New'))).toEqual(['transitions/1', 'states', 'states/0/label/it']);
  });
});

describe('conditions', () => {
  const at = ['transitions', 0, 'when', 'all', 0];
  it('take the control of the field and the operator', () => {
    const form = (key: string, operator: string) => valueForm(fields.find((item) => item.key === key), operator);
    expect([form('subject', 'equal'), form('open-tasks', 'less'), form('priority', 'none-of'), form('due', 'before'), form('due', 'older-than'), form('answered', 'before'), form('answered', 'within'), form('assignee', 'actor'), form('subject', 'less'), form('gone', 'equal'), form('gone', 'empty')]).toEqual([
      'text', 'number', 'options', 'date', 'days', 'instant', 'duration', 'none', 'unknown', 'unknown', 'none',
    ]);
  });

  it('keep the operator a new field has, and a value only in the same form', () => {
    let next = chooseField(drawing(), at, fields[1]!, fields);
    expect(valueAt(next.definition, at)).toEqual({ field: 'open-tasks', is: 'not-empty' });
    next = edit(chooseOperator(next, at, 'equal', fields[1]), [...at, 'value'], 3);
    expect(valueAt(chooseOperator(next, at, 'less', fields[1]).definition, at)).toEqual({ field: 'open-tasks', is: 'less', value: 3 });
    expect(valueAt(chooseField(next, at, fields[0]!, fields).definition, at)).toEqual({ field: 'subject', is: 'equal' });
    next = edit(edit(drawing(), at, { field: 'priority', is: 'one-of' }), [...at, 'value'], ['High']);
    expect(valueAt(chooseField(next, at, fields[3]!, fields).definition, at)).toEqual({ field: 'area', is: 'one-of' });
  });

  it('take an empty group away with its last condition, and the member with the last group', () => {
    expect(countConditions(valueAt(definition(), ['transitions', 0, 'when']))).toBe(2);
    let next = removeRule(drawing(), ['transitions', 0, 'when', 'all', 1, 'any', 0]);
    expect(valueAt(next.definition, ['transitions', 0, 'when'])).toEqual({ all: [{ field: 'resolution', is: 'not-empty' }] });
    next = removeRule(next, at);
    expect(valueAt(next.definition, ['transitions', 0])).not.toHaveProperty('when');
  });

  it('move the problems of a group when it changes its name', () => {
    expect(paths(chooseGroup(drawing('$.transitions[0].when.all[1].any[0].value'), ['transitions', 0, 'when'], 'any'))).toEqual(['transitions/0/when/any/1/any/0/value']);
  });

  it('write durations as the server reads them', () => {
    expect([readDuration('P14D'), readDuration('PT90M'), readDuration('P1DT2H'), readDuration('P2W'), readDuration('PT0M'), readDuration('P1M'), readDuration(3)]).toEqual([
      { amount: 14, unit: 'D' }, { amount: 90, unit: 'M' }, { amount: 26, unit: 'H' }, { amount: 2, unit: 'W' }, { amount: 0, unit: 'M' }, undefined, undefined,
    ]);
    expect([readDuration('PT24H'), readDuration('PT60M'), readDuration('P7D')]).toEqual([{ amount: 24, unit: 'H' }, { amount: 60, unit: 'M' }, { amount: 7, unit: 'D' }]);
    expect([writeDuration(14, 'D'), writeDuration(3, 'H')]).toEqual(['P14D', 'PT3H']);
  });
});

describe('what a kind offers', () => {
  it('is only what the host has, with someone to choose', () => {
    const address = { ...fields[0]!, key: 'requester', type: 'address' as const };
    expect(offeredEffects(kind())).toEqual([]);
    expect(offeredEffects(kind({ mail: true }))).toEqual([]);
    expect(offeredEffects(kind({ mail: true, notifications: true, webhooks: ['a.b'], fields: [...fields, address] }))).toEqual(['notify', 'mail', 'webhook']);
    expect(newEffect('mail', kind({ fields: [address] }))).toEqual({ mail: { to: 'requester', title: {}, text: {} } });
    expect(newEffect('webhook', kind({ webhooks: ['a.b', 'a.c'] }))).toEqual({ webhook: '' });
  });
  it('names the placeholders, without the state before at the start', () => {
    expect(placeholders(kind(), true)).toEqual(['subject', 'open-tasks', 'priority', 'area', 'due', 'answered', 'move.to']);
    expect(placeholders(kind(), false).slice(-2)).toEqual(['move.from', 'move.to']);
  });
});

describe('the words', () => {
  it('say what the host does', () => {
    // `within` looks both ways, and the permission of an action is asked at every move, a trigger included.
    expect([en['kit.workflows.op_within'], it_['kit.workflows.op_within']]).toEqual(['is no further from now than', 'dista da adesso non più di']);
    for (const text of [en['kit.workflows.action_permission'], it_['kit.workflows.action_permission']]) expect(text).not.toMatch(/publish|pubblic/i);
    expect(it_['kit.workflows.who_everyone']).toBe("Chiunque possa vedere l'elemento");
  });
});

describe('the diagram', () => {
  it('puts the states in columns by category and joins each pair once', () => {
    const { nodes, edges, anywhere } = layoutWorkflow({ ...definition(), transitions: [...definition().transitions, { key: 'close-2', from: ['new'], to: 'closed' }, { from: ['gone'], to: 'new' }] }, 'it');
    expect(nodes.map((node) => [node.key, node.name, node.start])).toEqual([['new', 'Nuovo', true], ['waiting', 'Waiting', false], ['closed', 'Chiuso', false]]);
    expect(new Set(nodes.map((node) => node.x)).size).toBe(3);
    expect(edges.map((edge) => [edge.from, edge.to, edge.transitions])).toEqual([['new', 'closed', [0, 2]], ['waiting', 'closed', [0]]]);
    expect(anywhere.map((edge) => edge.to)).toEqual(['new']);
  });
  it('draws each line once whatever text the keys of a draft hold', () => {
    const keys = ['*', '', 'a', 'a b', 'b', 'b c', 'c'];
    const { edges, anywhere } = layoutWorkflow({ states: keys.map((key) => ({ key })), transitions: [{ from: '*', to: 'a' }, { from: ['*'], to: 'a' }, { from: ['a b'], to: 'c' }, { from: ['a'], to: 'b c' }] }, 'en');
    const lines = [...edges, ...anywhere];
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);
    expect(lines.filter((line) => line.from === 'a b')).toHaveLength(1);
    expect(lines.filter((line) => line.from === 'a')).toHaveLength(1);
  });
  it('keeps a long name on two lines', () => {
    expect(wrapName('Waiting for the supplier to answer the second question')).toEqual(['Waiting for the', 'supplier to answ...']);
    expect(wrapName('Donaudampfschifffahrtsgesellschaftskapitan')).toEqual(['Donaudampfschifffah', 'rtsgesellschafts...']);
    expect(wrapName('等待供应商的回复然后继续处理问题').every((line) => [...line].length <= 11)).toBe(true);
    expect(wrapName('New')).toEqual(['New']);
  });
});
