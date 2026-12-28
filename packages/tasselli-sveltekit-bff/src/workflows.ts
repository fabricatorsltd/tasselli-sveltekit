import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { AppError } from './internal/app-error.ts';
import { answerError } from './internal/error-response.ts';
import { bffInternals } from './internal/bff-internals.ts';
import { confirmedWrites } from './internal/confirmed-write.ts';
import { readJsonBody } from './internal/json-body.ts';
import { safePath } from './internal/target.ts';
import { envelopeValue } from './session.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import type { RouteMatcher } from './transport.ts';

// The workflows an administrator draws, through the BFF (RFC 0023): each route opens the browser's context, asks the
// product which scope the request manages, calls Tasselli's routes (MapTasselliWorkflows) with the sealed session, and
// answers a body rebuilt from checked fields. A definition alone passes as it is: what this Kit does not know yet in it
// has to survive an edit, and Tasselli validates it.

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

export interface WorkflowsOptions<Product> {
  /** The backend prefix of `MapTasselliWorkflows`. Default `/workflows`. */
  upstream?: string;
  /**
   * The scope (the tenant) a request manages, from the product's server-side context. Required: there is no default. A
   * value the browser sent (a query parameter) is used only when this callback admits it. Null, undefined, a malformed
   * scope or one under `tasselli:` answers 404 `Bff.RouteRejected` without a backend call. Tasselli's `IWorkflowAccess`
   * decides again whether the person may draw.
   */
  scope: (event: RequestEvent, context: KitContext<Product>) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * The host put a step-up (`RequireTasselliAssurance`) on the `Publish` route of `MapTasselliWorkflows`. `publish` then
   * goes through the BFF's `elevation.stepUpWrite`: a held step-up proof travels once in the step-up header, and a
   * refusal answers 409 `Bff.StepUpRequired`, which the browser's step-up dialog answers before the person sends the
   * write again. Default false. Throws `TypeError` at creation when the BFF's step-up strategy has no header.
   */
  stepUp?: boolean;
  /**
   * The host declared action confirmation (`RequireTasselliActionConfirmation`) on the `Publish` route. `publish` then
   * goes as the ceremony table's `confirm` writes do: a challenge is held in the context and answered as 403
   * `Bff.ActionConfirmationRequired`, and after `actionConfirmation()` verified it the same request is sent once more
   * with the ticket. Default false. Throws `TypeError` at creation with `stepUp`, without `actionConfirmation()` in the
   * ceremony table, and when the route the BFF lists first for the write is not `confirmable`.
   */
  confirm?: boolean;
}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. Route parameters are `id` and, for `version`, `number`. */
export interface Workflows {
  /** GET `?variant=`: `{ kinds: WorkflowKind[], limits: WorkflowLimits }`; the custom fields are those of the variant. */
  kinds: RequestHandler;
  /** GET: `{ workflows: WorkflowSummary[] }`. */
  list: RequestHandler;
  /** POST `{ kind, variant }`: a `WorkflowDetail`, a copy of the workflow without variant, or the one the variant has. */
  create: RequestHandler;
  /** GET: a `WorkflowDetail`. */
  get: RequestHandler;
  /** PUT `{ revision, definition }`: the `WorkflowDetail` with the new revision, also when the draft has problems. */
  saveDraft: RequestHandler;
  /** DELETE `?revision=`: 204. A workflow that was never published goes with its draft. */
  discardDraft: RequestHandler;
  /** POST `{ revision }`: the new `WorkflowVersion`. 422 `Workflows.Invalid` for a draft with problems: `get` lists them. */
  publish: RequestHandler;
  /** GET: `{ versions: WorkflowVersion[] }`, the newest first. */
  versions: RequestHandler;
  /** GET, route parameters `id` and `number`: `{ number, definition }`. */
  version: RequestHandler;
}

const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const scopePattern = /^[A-Za-z0-9._:/-]{1,200}$/;
// The key of a kind, a variant, a state, a mark (WorkflowKeys.IsKey).
const keyPattern = /^[A-Za-z0-9_-]{1,64}$/;
const numberPattern = /^[1-9][0-9]{0,9}$/;
const revisionPattern = /^(?:0|[1-9][0-9]{0,9})$/;
const problemPattern = /^Workflows\.Problem\.[A-Za-z]{1,64}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const futureWord = /^[a-z][A-Za-z0-9]{0,31}$/;
const operatorPattern = /^[a-z][a-z0-9-]{0,63}$/;
const fieldTypes = new Set<string>(['text', 'number', 'yesNo', 'date', 'instant', 'choice', 'choices', 'person', 'address']);
const limitNames = ['bytes', 'keyLength', 'languages', 'states', 'transitions', 'who', 'conditions', 'levels', 'options', 'effects', 'recipients', 'titleLength', 'textLength'] as const;
const maximumRevision = 2_147_483_646;
const bodyLimit = 8 * 1024;
// WorkflowLimits.MaximumBytes, and what the host allows around the definition.
const draftLimit = 256 * 1024 + 1024;
const listLimit = 10_000;
const noStore = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isInteger = (value: unknown, min: number, max: number): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

function invalid(): never {
  throw new AppError('Bff.InvalidBackendResponse', 502);
}

function rejected(): never {
  throw new AppError('Bff.RouteRejected', 404);
}

function badInput(): never {
  throw new AppError('Bff.InvalidInput', 400);
}

function text(value: unknown, max = 10_000): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') invalid();
  return value;
}

function list<T>(value: unknown, read: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > listLimit) invalid();
  return value.map(read);
}

function texts(value: unknown): WorkflowText {
  if (!isObject(value)) invalid();
  const entries = Object.entries(value);
  if (entries.length === 0 || entries.length > 200) invalid();
  return Object.fromEntries(entries.map(([language, item]) => [language, text(item)]));
}

const option = (value: unknown): WorkflowOption => (isObject(value) ? { key: text(value.key), label: texts(value.label) } : invalid());
const declaration = (value: unknown): WorkflowDeclaration => (isObject(value) ? { key: text(value.key), description: text(value.description) } : invalid());

function field(value: unknown): WorkflowField {
  if (!isObject(value) || typeof value.type !== 'string' || !futureWord.test(value.type)) invalid();
  return {
    key: text(value.key),
    label: texts(value.label),
    type: fieldTypes.has(value.type) ? (value.type as WorkflowFieldType) : 'unknown',
    options: list(value.options, option),
    operators: list(value.operators, (item) => (typeof item === 'string' && operatorPattern.test(item) ? item : invalid())),
    texts: flag(value.texts),
  };
}

function action(value: unknown): WorkflowActionInfo {
  if (!isObject(value)) invalid();
  return {
    key: text(value.key),
    description: text(value.description),
    permission: value.permission === null || value.permission === undefined ? null : text(value.permission),
    parameters: list(value.parameters, (item) => (isObject(item) ? { key: text(item.key), label: texts(item.label), options: list(item.options, option) } : invalid())),
  };
}

function kind(value: unknown): WorkflowKind {
  if (!isObject(value) || !isInteger(value.maximumWorkflows, 0, 1_000_000)) invalid();
  return {
    key: text(value.key),
    languages: list(value.languages, (item) => text(item)),
    variants: list(value.variants, option),
    fields: list(value.fields, field),
    permissions: list(value.permissions, (item) => text(item)),
    roles: list(value.roles, option),
    marks: list(value.marks, declaration),
    triggers: list(value.triggers, declaration),
    actions: list(value.actions, action),
    webhooks: list(value.webhooks, (item) => text(item)),
    notifications: flag(value.notifications),
    mail: flag(value.mail),
    startEffects: flag(value.startEffects),
    overrides: value.overrides === true,
    maximumWorkflows: value.maximumWorkflows,
  };
}

function kindList(data: unknown): { kinds: WorkflowKind[]; limits: WorkflowLimits } {
  const value = envelopeValue(data);
  if (!isObject(value) || !isObject(value.limits)) invalid();
  const given = value.limits;
  const limits = Object.fromEntries(limitNames.map((name) => [name, isInteger(given[name], 0, 1_000_000_000) ? given[name] : invalid()])) as unknown as WorkflowLimits;
  return { kinds: list(value.kinds, kind), limits };
}

function version(value: unknown): WorkflowVersion {
  if (!isObject(value) || !isInteger(value.number, 1, 2_147_483_647)) invalid();
  if (typeof value.at !== 'string' || !instantPattern.test(value.at) || !Number.isFinite(Date.parse(value.at))) invalid();
  return { number: value.number, at: value.at };
}

function summary(value: unknown): WorkflowSummary {
  if (!isObject(value) || typeof value.id !== 'string' || !guidPattern.test(value.id) || !isInteger(value.revision, 0, 2_147_483_647)) invalid();
  return {
    id: value.id,
    kind: text(value.kind),
    variant: value.variant === null || value.variant === undefined ? null : text(value.variant),
    version: value.version === null || value.version === undefined ? null : version(value.version),
    revision: value.revision,
    hasDraft: flag(value.hasDraft),
  };
}

function problem(value: unknown): WorkflowProblem {
  if (!isObject(value) || typeof value.code !== 'string' || !problemPattern.test(value.code) || typeof value.path !== 'string') invalid();
  const { max } = value;
  if (max !== null && max !== undefined && !isInteger(max, 0, 1_000_000_000)) invalid();
  // A path names members of the draft, which can be long; its start still leads to the place.
  return { code: value.code, path: value.path.slice(0, 1000), max: max ?? null };
}

function content(value: unknown): WorkflowContent | null {
  if (value === null || value === undefined) return null;
  if (!isObject(value) || !isObject(value.definition)) invalid();
  return { definition: value.definition, problems: list(value.problems, problem) };
}

function detail(data: unknown): WorkflowDetail {
  const value = envelopeValue(data);
  if (!isObject(value)) invalid();
  return { workflow: summary(value.workflow), current: content(value.current), draft: content(value.draft) };
}

function workflowList(data: unknown): { workflows: WorkflowSummary[] } {
  const value = envelopeValue(data);
  if (!isObject(value)) invalid();
  return { workflows: list(value.workflows, summary) };
}

function versionList(data: unknown): { versions: WorkflowVersion[] } {
  const value = envelopeValue(data);
  if (!isObject(value)) invalid();
  return { versions: list(value.versions, version) };
}

function versionRead(data: unknown): { number: number; definition: WorkflowDefinition } {
  const value = envelopeValue(data);
  if (!isObject(value) || !isInteger(value.number, 1, 2_147_483_647) || !isObject(value.definition)) invalid();
  return { number: value.number, definition: value.definition };
}

/**
 * The upstream routes of the workflow management under `upstream` (default `/workflows`). Pass them in
 * `createBff({ routes })`: `createWorkflows` refuses a BFF whose transport would not accept them.
 */
export function workflowRoutes(upstream = '/workflows'): RouteMatcher[] {
  checkUpstream(upstream);
  const base = upstream.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const scope = 'scope=[A-Za-z0-9._%-]{1,600}';
  const scoped = new RegExp(`^\\?${scope}$`);
  const workflow = `${base}/workflows/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;
  const route = (method: RouteMatcher['method'], path: string, extra: Partial<RouteMatcher> = {}): RouteMatcher => ({ method, path: new RegExp(`^${path}$`), query: scoped, ...extra });
  return [
    route('GET', `${base}/kinds`, { query: new RegExp(`^\\?${scope}(?:&variant=[A-Za-z0-9_-]{1,64})?$`) }),
    route('GET', `${base}/workflows`),
    route('POST', `${base}/workflows`),
    route('GET', workflow),
    route('PUT', `${workflow}/draft`),
    route('DELETE', `${workflow}/draft`, { bodyless: true, query: new RegExp(`^\\?${scope}&revision=[0-9]{1,10}$`) }),
    route('POST', `${workflow}/publish`, { confirmable: true }),
    route('GET', `${workflow}/versions`),
    route('GET', `${workflow}/versions/[1-9][0-9]{0,9}`),
  ];
}

function checkUpstream(upstream: unknown): asserts upstream is string {
  if (typeof upstream !== 'string' || !safePath(upstream) || upstream.endsWith('/') || upstream.includes('%')) {
    throw new TypeError('upstream must be a backend path without a trailing slash.');
  }
}

function checkedScope(value: unknown): string {
  if (typeof value !== 'string' || !scopePattern.test(value) || /^tasselli:/i.test(value)) rejected();
  return value;
}

function exactly(body: Record<string, unknown> | undefined, names: readonly string[]): Record<string, unknown> {
  if (!body || Object.keys(body).length !== names.length || names.some((name) => !Object.hasOwn(body, name))) badInput();
  return body;
}

function revisionOf(value: unknown): number {
  if (!isInteger(value, 0, maximumRevision)) badInput();
  return value;
}

/**
 * The workflow management routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an
 * invalid `upstream`, and when the BFF's routes do not include `workflowRoutes(upstream)`.
 */
export function createWorkflows<Product, State = unknown>(bff: Bff<Product, State>, options: WorkflowsOptions<Product>): Workflows {
  const internals = bffInternals.get(bff);
  if (!internals) throw new TypeError('createWorkflows needs the BFF that createBff returned.');
  if (!options || typeof options.scope !== 'function') throw new TypeError('createWorkflows needs scope, the callback that names the scope of a request.');
  if (options.stepUp !== undefined && typeof options.stepUp !== 'boolean') throw new TypeError('stepUp is true or false.');
  if (options.confirm !== undefined && typeof options.confirm !== 'boolean') throw new TypeError('confirm is true or false.');
  if (options.confirm === true && options.stepUp === true) throw new TypeError('confirm and stepUp exclude each other: the host\'s confirmation asks for the step-up at the verification.');
  const upstream = options.upstream ?? '/workflows';
  checkUpstream(upstream);
  const sample = `${upstream}/workflows/00000000-0000-0000-0000-000000000000`;
  // Every call the routes make, as the transport would match it: a missing route would only fail at request time.
  const samples: Array<[RouteMatcher['method'], string, string]> = [
    ['GET', `${upstream}/kinds`, '?scope=a%3Ab&variant=bug'],
    ['GET', `${upstream}/workflows`, '?scope=a%3Ab'],
    ['POST', `${upstream}/workflows`, '?scope=a'],
    ['GET', sample, '?scope=a'],
    ['PUT', `${sample}/draft`, '?scope=a'],
    ['DELETE', `${sample}/draft`, '?scope=a&revision=3'],
    ['POST', `${sample}/publish`, '?scope=a'],
    ['GET', `${sample}/versions`, '?scope=a'],
    ['GET', `${sample}/versions/12`, '?scope=a'],
  ];
  const matching = ([method, path, query]: (typeof samples)[number]) => internals.routes.find((route) => route.method === method && route.path.test(path) && route.query?.test(query) === true);
  for (const entry of samples) {
    if (!matching(entry)) throw new TypeError(`The BFF does not accept ${entry[0]} ${entry[1]}: add workflowRoutes(${JSON.stringify(upstream)}) to the routes of createBff.`);
  }
  const { session, layer, elevation } = bff;
  const stepUp = options.stepUp === true;
  const confirms = options.confirm === true ? confirmedWrites.get(bff.ceremonies) : undefined;
  if (options.confirm === true) {
    if (!confirms?.verifies) throw new TypeError('confirm needs the verification entry: add actionConfirmation() to the ceremony table.');
    // The write's key, guard and ticket go only to a route marked confirmable; the first route the BFF matches is the one used.
    if (!matching(['POST', `${sample}/publish`, '?scope=a'])?.confirmable) throw new TypeError(`confirm needs the publish route listed as confirmable: list workflowRoutes(${JSON.stringify(upstream)}) before any other route for it.`);
  }
  // The publication sends the proof in the header; without one the step-up write would spend the proof and answer 503.
  if (stepUp && elevation.strategy.header === null) throw new TypeError('stepUp needs a step-up strategy with a header.');
  const strategy = session.strategy;

  function signedIn(event: RequestEvent, context: KitContext<Product>) {
    const facts = strategy.inspect(event, context);
    if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
  }

  async function scopeQuery(event: RequestEvent, context: KitContext<Product>): Promise<string> {
    return `?scope=${encodeURIComponent(checkedScope(await options.scope(event, context)))}`;
  }

  // A confirmed publication runs under the lock the ceremonies hold, as the verification of its challenge does.
  function route(method: 'GET' | 'POST' | 'PUT' | 'DELETE', what: string, run: (event: RequestEvent, context: KitContext<Product>) => Promise<Response>, confirmed = false): RequestHandler {
    const open = confirmed && confirms ? (event: RequestEvent, inner: (context: KitContext<Product>) => Promise<Response>) => confirms.withContext(event, inner as (context: KitContext<unknown>) => Promise<Response>) : layer.withContext.bind(layer);
    return async (event) => {
      try {
        // SvelteKit hands a HEAD to the GET export and drops the body.
        const asked = event.request.method;
        if (asked !== method && !(method === 'GET' && asked === 'HEAD')) rejected();
        return await open(event, async (context) => {
          if (method !== 'GET') session.admitWrite(event, context);
          signedIn(event, context);
          return run(event, context);
        });
      } catch (error) {
        // The name of the failure and the trace id only: a body holds what the administrator wrote.
        if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Workflow ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
        return answerError(error, event);
      }
    };
  }

  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: noStore });

  function workflowPath(event: RequestEvent): string {
    const { id } = event.params;
    if (typeof id !== 'string' || !guidPattern.test(id)) rejected();
    return `${upstream}/workflows/${id}`;
  }

  // One value of a query parameter, or null when it is missing.
  function single(event: RequestEvent, name: string, pattern: RegExp): string | null {
    const values = event.url.searchParams.getAll(name);
    if (values.length > 1 || (values.length === 1 && !pattern.test(values[0]!))) badInput();
    return values[0] ?? null;
  }

  async function read<T>(event: RequestEvent, context: KitContext<Product>, path: string, parse: (data: unknown) => T, extra = ''): Promise<Response> {
    const query = (await scopeQuery(event, context)) + extra;
    return reply((await session.call(event, context, path, { query, parse })).data);
  }

  async function write(event: RequestEvent, context: KitContext<Product>, method: 'POST' | 'PUT' | 'DELETE', path: string, body: Record<string, unknown> | undefined, extra = ''): Promise<unknown> {
    const query = (await scopeQuery(event, context)) + extra;
    return (await session.authenticatedUpstream(event, context, path, { method, query, ...(body === undefined ? {} : { body }) })).data;
  }

  async function publication(event: RequestEvent, context: KitContext<Product>, path: string, body: { revision: number }): Promise<unknown> {
    if (confirms) {
      const query = await scopeQuery(event, context);
      try {
        return (await confirms.send(event, context as KitContext<unknown>, { method: 'POST', path, query, body: JSON.stringify(body) })).data;
      } catch (error) {
        // The confirmation filter answers a scope the person may not manage, or an unknown id, with an empty 404.
        if (error instanceof AppError && error.source === 'backend' && error.status === 404 && error.code === 'Backend.RequestFailed') throw new AppError('Workflows.NotFound', 404, { source: 'backend' });
        throw error;
      }
    }
    if (!stepUp) return write(event, context, 'POST', path, body);
    const query = await scopeQuery(event, context);
    return (await elevation.stepUpWrite(event, context, path, body, { method: 'POST', query, fresh: true })).data;
  }

  return Object.freeze({
    kinds: route('GET', 'kind list', async (event, context) => {
      const variant = single(event, 'variant', keyPattern);
      return read(event, context, `${upstream}/kinds`, kindList, variant === null ? '' : `&variant=${variant}`);
    }),
    list: route('GET', 'list', (event, context) => read(event, context, `${upstream}/workflows`, workflowList)),
    create: route('POST', 'create', async (event, context) => {
      const body = exactly(await readJsonBody(event.request, bodyLimit), ['kind', 'variant']);
      if (![body.kind, body.variant].every((item) => typeof item === 'string' && keyPattern.test(item))) badInput();
      return reply(detail(await write(event, context, 'POST', `${upstream}/workflows`, { kind: body.kind, variant: body.variant })));
    }),
    get: route('GET', 'read', async (event, context) => read(event, context, workflowPath(event), detail)),
    saveDraft: route('PUT', 'draft write', async (event, context) => {
      const path = workflowPath(event);
      const body = exactly(await readJsonBody(event.request, draftLimit), ['revision', 'definition']);
      if (!isObject(body.definition)) badInput();
      return reply(detail(await write(event, context, 'PUT', `${path}/draft`, { revision: revisionOf(body.revision), definition: body.definition })));
    }),
    discardDraft: route('DELETE', 'draft delete', async (event, context) => {
      const path = workflowPath(event);
      const revision = single(event, 'revision', revisionPattern) ?? badInput();
      await write(event, context, 'DELETE', `${path}/draft`, undefined, `&revision=${revisionOf(Number(revision))}`);
      return new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });
    }),
    publish: route('POST', 'publication', async (event, context) => {
      const path = workflowPath(event);
      const body = exactly(await readJsonBody(event.request, bodyLimit), ['revision']);
      return reply(version(envelopeValue(await publication(event, context, `${path}/publish`, { revision: revisionOf(body.revision) }))));
    }, true),
    versions: route('GET', 'version list', async (event, context) => read(event, context, `${workflowPath(event)}/versions`, versionList)),
    version: route('GET', 'version read', async (event, context) => {
      const path = workflowPath(event);
      const { number } = event.params;
      if (typeof number !== 'string' || !numberPattern.test(number)) rejected();
      return read(event, context, `${path}/versions/${number}`, versionRead);
    }),
  });
}
