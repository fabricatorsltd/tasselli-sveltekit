// The workflow editor's types and its calls: the shapes the BFF answers (`createWorkflows` of
// `@tasselli/sveltekit-bff/workflows`), the part of the presentation client the editor uses, and the view of one entity that a
// route of the product answers. Plain TypeScript; it loads on the server and in workerd. The words for a refusal
// (`Workflows.*`) are in the provider's error messages.

/** What a field holds. `unknown` is a type this Kit does not know yet. */
export type WorkflowFieldType = 'text' | 'number' | 'yesNo' | 'date' | 'instant' | 'choice' | 'choices' | 'person' | 'address' | 'unknown';

/** A text by language; `und` is a text for every language. The first one stands in for the others. */
export type WorkflowText = Record<string, string>;

/** The JSON of a workflow, as Tasselli stores it. A draft can hold anything, so every member has to be looked at before it is used. */
export type WorkflowDefinition = Record<string, unknown>;

export interface WorkflowOption {
  key: string;
  label: WorkflowText;
}

/** A mark or a trigger that the code of the host declares. */
export interface WorkflowDeclaration {
  key: string;
  description: string;
}

export interface WorkflowField {
  /** `custom.` comes before the key of a custom field. */
  key: string;
  label: WorkflowText;
  type: WorkflowFieldType;
  options: WorkflowOption[];
  operators: string[];
  /** Whether a text may show the value. */
  texts: boolean;
}

export interface WorkflowActionParameter {
  key: string;
  label: WorkflowText;
  options: WorkflowOption[];
}

export interface WorkflowActionInfo {
  key: string;
  description: string;
  /** The permission the action asks for at every move, or null. */
  permission: string | null;
  parameters: WorkflowActionParameter[];
}

/** What the editor can offer for a kind of entity. */
export interface WorkflowKind {
  key: string;
  /** The languages the host accepts; empty accepts every language. */
  languages: string[];
  variants: WorkflowOption[];
  fields: WorkflowField[];
  permissions: string[];
  roles: WorkflowOption[];
  marks: WorkflowDeclaration[];
  triggers: WorkflowDeclaration[];
  actions: WorkflowActionInfo[];
  webhooks: string[];
  notifications: boolean;
  mail: boolean;
  /** Whether something can happen at the start. */
  startEffects: boolean;
  /** Whether a transition may let somebody pass its conditions with a reason: the host has the audit trail that keeps it. False with an older host. */
  overrides: boolean;
  maximumWorkflows: number;
}

export interface WorkflowLimits {
  bytes: number;
  keyLength: number;
  languages: number;
  states: number;
  transitions: number;
  who: number;
  conditions: number;
  levels: number;
  options: number;
  effects: number;
  recipients: number;
  titleLength: number;
  textLength: number;
}

export interface WorkflowVersion {
  number: number;
  /** ISO 8601. */
  at: string;
}

export interface WorkflowSummary {
  /** A lowercase Guid. */
  id: string;
  kind: string;
  /** Null for the workflow of every variant without one of its own. */
  variant: string | null;
  /** The version in force, or null when none was published. */
  version: WorkflowVersion | null;
  /** What a write sends back; a stale one answers 409 `Workflows.DraftChanged`. */
  revision: number;
  hasDraft: boolean;
}

export interface WorkflowProblem {
  /** `Workflows.Problem.*`. */
  code: string;
  /** The JSON path of the place, such as `$.transitions[0].when.all[1].value`. */
  path: string;
  /** The limit that was passed, or null. */
  max: number | null;
}

export interface WorkflowContent {
  definition: WorkflowDefinition;
  problems: WorkflowProblem[];
}

export interface WorkflowDetail {
  workflow: WorkflowSummary;
  /** The version in force, or null. */
  current: WorkflowContent | null;
  draft: WorkflowContent | null;
}

/**
 * The part of the presentation client (`createClient()` of `/client`) the editor calls; the client satisfies it as is.
 * `get` takes the full path, `apiBase` included; `operation` adds `apiBase` itself and sends the CSRF token. The BFF's
 * answers are the body itself, with no `state` and `value` around it.
 */
export interface WorkflowClient {
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
  /** `confirmable` asks the BFF for the first send of a confirmed publication (`confirm`). */
  operation(path: string, body?: unknown, options?: { method?: 'POST' | 'PUT' | 'DELETE'; confirmable?: boolean }): Promise<unknown>;
}

/** The calls of the editor, one for each handler of `createWorkflows`. */
export interface WorkflowApi {
  kinds(variant?: string | null): Promise<{ kinds: WorkflowKind[]; limits: WorkflowLimits }>;
  list(): Promise<{ workflows: WorkflowSummary[] }>;
  create(kind: string, variant: string): Promise<WorkflowDetail>;
  get(id: string): Promise<WorkflowDetail>;
  saveDraft(id: string, revision: number, definition: WorkflowDefinition): Promise<WorkflowDetail>;
  discardDraft(id: string, revision: number): Promise<void>;
  publish(id: string, revision: number, call?: { confirmable?: true }): Promise<WorkflowVersion>;
  versions(id: string): Promise<{ versions: WorkflowVersion[] }>;
  version(id: string, number: number): Promise<{ number: number; definition: WorkflowDefinition }>;
}

/** The calls for one scope, sent as `?scope=`; without one the product's callback picks. `apiBase` is the provider's, default `/api`. */
export function workflowApi(client: WorkflowClient, { scope, apiBase = '/api' }: { scope?: string | undefined; apiBase?: string } = {}): WorkflowApi {
  const query = (extra: Record<string, string> = {}) => {
    const text = new URLSearchParams({ ...(scope === undefined ? {} : { scope }), ...extra }).toString();
    return text ? `?${text}` : '';
  };
  const at = (id: string) => `/workflows/${encodeURIComponent(id)}`;
  const read = <T>(path: string, extra?: Record<string, string>) => client.get<T>(`${apiBase}${path}${query(extra)}`);
  return {
    kinds: (variant) => read('/workflows/kinds', variant ? { variant } : {}),
    list: () => read('/workflows'),
    create: async (kind, variant) => (await client.operation(`/workflows${query()}`, { kind, variant }, { method: 'POST' })) as WorkflowDetail,
    get: (id) => read(at(id)),
    saveDraft: async (id, revision, definition) => (await client.operation(`${at(id)}/draft${query()}`, { revision, definition }, { method: 'PUT' })) as WorkflowDetail,
    discardDraft: async (id, revision) => void (await client.operation(`${at(id)}/draft${query({ revision: String(revision) })}`, undefined, { method: 'DELETE' })),
    publish: async (id, revision, call) => (await client.operation(`${at(id)}/publish${query()}`, { revision }, { method: 'POST', ...(call?.confirmable ? { confirmable: true } : {}) })) as WorkflowVersion,
    versions: (id) => read(`${at(id)}/versions`),
    version: (id, number) => read(`${at(id)}/versions/${number}`),
  };
}

/** What a state means to the code, whatever its name. */
export type WorkflowCategory = 'to-do' | 'in-progress' | 'done';

export interface WorkflowState {
  key: string;
  label: string;
  category: WorkflowCategory;
  marks: readonly string[];
  retired: boolean;
}

/** A button of an entity. One whose conditions are not met says why, in the words of the administrator. */
export interface WorkflowTransitionView {
  key: string;
  label: string;
  to: WorkflowState;
  allowed: boolean;
  /** The conditions are not met, and this person may still make the move by writing a reason. */
  canOverride: boolean;
  message: string | null;
}

/** The state of an entity and the transitions this person may make, as `IWorkflows.ViewAsync` returns them. */
export interface WorkflowView {
  state: WorkflowState;
  transitions: readonly WorkflowTransitionView[];
}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const categories: Readonly<Record<string, WorkflowCategory>> = { 0: 'to-do', 1: 'in-progress', 2: 'done', todo: 'to-do', inprogress: 'in-progress', done: 'done' };

function stateOf(value: unknown): WorkflowState {
  if (!isObject(value) || typeof value.key !== 'string') throw new TypeError('A state of the workflow view has no key.');
  // System.Text.Json writes an enum as its number, or as its name in the case the host chose.
  const category = categories[String(value.category).toLowerCase().replaceAll(/[-_]/g, '')];
  return {
    key: value.key,
    label: typeof value.label === 'string' && value.label.trim() ? value.label : value.key,
    category: category ?? 'to-do',
    marks: Array.isArray(value.marks) ? value.marks.filter((mark) => typeof mark === 'string') : [],
    retired: value.retired === true,
  };
}

/**
 * The `WorkflowView` that a route of the product answered, checked and in one form: the category may come as the number or
 * the name of the .NET enum. Throws `TypeError` for anything else.
 */
export function readWorkflowView(value: unknown): WorkflowView {
  if (!isObject(value) || !Array.isArray(value.transitions)) throw new TypeError('This is not a workflow view.');
  return {
    state: stateOf(value.state),
    transitions: value.transitions.map((item: unknown) => {
      if (!isObject(item) || typeof item.key !== 'string') throw new TypeError('A transition of the workflow view has no key.');
      return { key: item.key, label: typeof item.label === 'string' && item.label.trim() ? item.label : item.key, to: stateOf(item.to), allowed: item.allowed === true, canOverride: item.canOverride === true && item.allowed !== true, message: typeof item.message === 'string' && item.message.trim() ? item.message : null };
    }),
  };
}
