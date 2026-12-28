// A host with workflows as the BFF answers for it: it keeps the drafts, counts the revisions and refuses a stale one.
import type { Page } from '@playwright/test';
import { authenticated, bff } from './ceremonies.js';

type Json = Record<string, any>;
const label = (en: string, it = en) => ({ en, it });
const all = ['empty', 'not-empty'];

export const limits = { bytes: 262144, states: 64, transitions: 256, who: 20, conditions: 20, levels: 3, effects: 10, recipients: 20, languages: 16, options: 256, keyLength: 64, titleLength: 160, textLength: 1000 };

export const kind = (more: Json = {}): Json => ({
  key: 'ticket',
  languages: ['en', 'it', 'de'],
  variants: [{ key: 'bug', label: label('Bug', 'Difetto') }],
  fields: [
    { key: 'subject', label: label('Subject', 'Oggetto'), type: 'text', options: [], operators: [...all, 'equal', 'contains'], texts: true },
    { key: 'priority', label: label('Priority', 'Priorità'), type: 'choice', options: [{ key: 'high', label: label('High', 'Alta') }, { key: 'low', label: label('Low', 'Bassa') }], operators: [...all, 'one-of', 'none-of'], texts: true },
    { key: 'open-tasks', label: label('Open tasks', 'Attività aperte'), type: 'number', options: [], operators: [...all, 'equal', 'less', 'more'], texts: true },
    { key: 'answered', label: label('Last answer', 'Ultima risposta'), type: 'instant', options: [], operators: [...all, 'before', 'older-than'], texts: true },
    { key: 'assignee', label: label('Assignee', 'Assegnatario'), type: 'person', options: [], operators: [...all, 'actor', 'not-actor'], texts: false },
    { key: 'requester', label: label('Requester address', 'Indirizzo del richiedente'), type: 'address', options: [], operators: all, texts: false },
  ],
  permissions: ['tickets.close', 'tickets.assign'],
  roles: [{ key: 'lead', label: label('Team lead', 'Responsabile') }],
  marks: [{ key: 'solved', description: 'Counts as solved in the reports' }],
  triggers: [{ key: 'customer-answered', description: 'The customer answers' }],
  actions: [{ key: 'assign-team', description: 'Assign to a team', permission: 'tickets.assign', parameters: [{ key: 'team', label: label('Team', 'Gruppo'), options: [{ key: 'support', label: label('Support', 'Assistenza') }, { key: 'sales', label: label('Sales', 'Vendite') }] }] }],
  webhooks: ['ticket.moved'],
  notifications: true,
  mail: true,
  startEffects: true,
  overrides: true,
  maximumWorkflows: 64,
  ...more,
});

export const definition = (): Json => ({
  languages: ['en', 'it'],
  start: { to: 'new' },
  states: [
    { key: 'new', label: label('New', 'Nuovo'), category: 'to-do' },
    { key: 'working', label: label('Working on it', 'In lavorazione'), category: 'in-progress' },
    { key: 'waiting', label: label('Waiting for the customer', 'In attesa del cliente'), category: 'in-progress' },
    { key: 'closed', label: label('Closed', 'Chiuso'), category: 'done', marks: ['solved'] },
  ],
  transitions: [
    { key: 'take', from: ['new'], to: 'working', label: label('Take it', 'Prendi in carico'), who: [{ everyone: true }] },
    { key: 'ask', from: ['working'], to: 'waiting', label: label('Ask the customer', 'Chiedi al cliente'), who: [{ person: 'assignee' }], then: [{ mail: { to: 'requester', title: label('About {subject}', 'Su {subject}'), text: label('We need to know more.', 'Ci servono altre informazioni.') } }] },
    { key: 'answered', from: ['waiting'], to: 'working', label: label('Answered', 'Risposto'), trigger: 'customer-answered', who: [] },
    { key: 'close', from: ['working', 'waiting'], to: 'closed', label: label('Close', 'Chiudi'), who: [{ permission: 'tickets.close' }, { role: 'lead' }], when: { all: [{ field: 'open-tasks', is: 'equal', value: 0 }] }, message: label('Finish the open tasks first.', 'Completa prima le attività aperte.'), later: { kept: true } },
    { key: 'reopen', from: '*', to: 'new', label: label('Reopen', 'Riapri'), who: [{ role: 'lead' }] },
  ],
});

/** 64 states in use and 36 retired, which is every state a host takes, and 200 transitions between them. */
export function large(): Json {
  const categories = ['to-do', 'in-progress', 'done'];
  const states = Array.from({ length: 100 }, (_, index) => ({ key: `s-${index}`, label: { en: `State ${index + 1}` }, category: categories[Math.floor(index / 34)], ...(index % 25 >= 16 ? { retired: true } : {}) }));
  const used = states.filter((state) => !('retired' in state));
  const transitions = Array.from({ length: 200 }, (_, index) => ({ key: `t-${index}`, from: [used[index % 64]!.key], to: used[(index * 7 + 1 + Math.floor(index / 64)) % 64]!.key, label: { en: `Move ${index + 1}` }, who: [{ everyone: true }] })).filter((move) => move.from[0] !== move.to);
  return { languages: ['en'], start: { to: 's-0' }, states, transitions };
}

export interface Host {
  workflows: Json[];
  /** What the host says about a definition that is saved. */
  check: (definition: Json) => { code: string; path: string; max: number | null }[];
  sent: Awaited<ReturnType<typeof bff>>;
  /** Somebody else saves a draft. */
  elsewhere: (change: (definition: Json) => void) => void;
}

const at = '2026-12-20T09:30:00Z';
export async function host(page: Page, options: { kind?: Json; definition?: Json; answers?: Parameters<typeof bff>[1] } = {}): Promise<Host> {
  const first = options.definition ?? definition();
  const workflow: Json = { id: 'w1', kind: 'ticket', variant: null, revision: 3, version: { number: 2, at }, versions: [{ number: 2, at, definition: first }, { number: 1, at: '2026-11-02T08:00:00Z', definition: { ...first, states: first.states.slice(0, 2), transitions: first.transitions.slice(0, 1) } }] };
  const it: Host = { workflows: [workflow], check: () => [], sent: [], elsewhere: () => {} };
  it.elsewhere = (change) => {
    const next = structuredClone(workflow.draft ?? workflow.versions[0].definition);
    change(next);
    Object.assign(workflow, { draft: next, revision: workflow.revision + 1 });
  };
  const summary = (item: Json) => ({ id: item.id, kind: item.kind, variant: item.variant, version: item.version, hasDraft: item.draft !== undefined, revision: item.revision });
  const detail = (item: Json) => ({ workflow: summary(item), current: item.version ? { definition: item.versions[0].definition, problems: [] } : null, draft: item.draft ? { definition: item.draft, problems: it.check(item.draft) } : null });
  const stale = { status: 409, body: { code: 'Workflows.DraftChanged', source: 'backend' } };
  const answers: Parameters<typeof bff>[1] = {
    'GET /state': { body: authenticated() },
    'GET /workflows/kinds': { body: { kinds: [options.kind ?? kind()], limits } },
    'GET /workflows': () => ({ body: { workflows: it.workflows.map(summary) } }),
    'GET /workflows/w1': () => ({ body: detail(workflow) }),
    'PUT /workflows/w1/draft': (body) => {
      if (body.revision !== workflow.revision) return stale;
      Object.assign(workflow, { draft: body.definition, revision: workflow.revision + 1 });
      return { body: detail(workflow) };
    },
    'DELETE /workflows/w1/draft': (_, _seen, query) => {
      if (query.get('revision') !== String(workflow.revision) || !workflow.draft) return stale;
      delete workflow.draft;
      workflow.revision += 1;
      return { status: 204 };
    },
    'POST /workflows/w1/publish': (body) => {
      if (body.revision !== workflow.revision || !workflow.draft) return stale;
      const version = { number: workflow.version.number + 1, at };
      workflow.versions.unshift({ ...version, definition: workflow.draft });
      delete workflow.draft;
      Object.assign(workflow, { version, revision: workflow.revision + 1 });
      return { body: version };
    },
    'GET /workflows/w1/versions': () => ({ body: { versions: workflow.versions.map(({ definition: _, ...version }: Json) => version) } }),
    'GET /workflows/w1/versions/1': () => ({ body: { number: 1, definition: workflow.versions.at(-1).definition } }),
    'POST /workflows': (body) => {
      const made = { id: 'w2', kind: body.kind, variant: body.variant, revision: 1, version: null, versions: [], draft: structuredClone(first) };
      it.workflows.push(made);
      return { body: detail(made) };
    },
    'GET /workflows/w2': () => ({ body: detail(it.workflows[1]!) }),
    'DELETE /workflows/w2/draft': (_, _seen, query) => {
      if (query.get('revision') !== String(it.workflows[1]!.revision)) return stale;
      it.workflows.pop();
      return { status: 204 };
    },
    ...options.answers,
  };
  it.sent = await bff(page, answers);
  return it;
}
