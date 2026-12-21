import type { RequestEvent, RequestHandler } from '@sveltejs/kit';
import type { KitContext } from './context.ts';
import type { Bff } from './index.ts';
import { AppError } from './internal/app-error.ts';
import { bffInternals } from './internal/bff-internals.ts';
import { confirmedWrites } from './internal/confirmed-write.ts';
import { readJsonBody } from './internal/json-body.ts';
import { safePath } from './internal/target.ts';
import { envelopeValue } from './session.ts';
import { visibleTraceId, type TraceLocals } from './trace.ts';
import { errorResponse, type RouteMatcher } from './transport.ts';

// A tenant's outbound webhook subscriptions through the BFF (RFC 0013): each route opens the browser's context, asks the
// product which scope the request manages, calls Tasselli's routes (MapTasselliWebhooks) with the sealed session, and
// answers a body rebuilt from checked fields. The browser never sees the backend, its cookies or its envelope. A signing
// secret reaches the browser once, in the answer of the write that made it: the BFF keeps no copy and logs nothing of a body.

// `unverified` and the reasons `host`, `rejected`, `refused`, `unconfirmed` and `collapsed` come with the Tasselli release that
// contains RFC 0015. `unknown` is a state or reason this Kit does not know yet: a newer host's value reaches the page as that,
// so one new member never breaks the list.
export type WebhookSubscriptionState = 'enabled' | 'disabled' | 'unverified' | 'unknown';
export type WebhookDisableReason = 'person' | 'failing' | 'gone' | 'host' | 'rejected' | 'unknown';
export type WebhookDeliveryState = 'pending' | 'leased' | 'delivered' | 'failed';
export type WebhookDeliveryEndReason = 'expired' | 'disabled' | 'urlChanged' | 'attempted' | 'unreadable' | 'refused' | 'unconfirmed' | 'collapsed' | 'unknown';
export type WebhookAttemptClass = 'delivered' | 'gone' | 'status' | 'timeout' | 'unreachable';

/** An event type a subscription can select. */
export interface WebhookType {
  key: string;
  description: string;
  /** A sample of the event's `data` object, or null. */
  example: unknown;
  deprecated: boolean;
  replacedBy: string | null;
}

export interface WebhookSecretInfo {
  /** A lowercase Guid. */
  id: string;
  createdAt: string;
  /** When the secret stops signing; null while it has no end. */
  expiresAt: string | null;
}

export interface WebhookSubscription {
  /** A lowercase Guid. */
  id: string;
  url: string;
  types: string[];
  allTypes: boolean;
  description: string | null;
  state: WebhookSubscriptionState;
  disabledReason: WebhookDisableReason | null;
  createdAt: string;
  urlChangedAt: string;
  failingSince: string | null;
  pausedUntil: string | null;
  secrets: WebhookSecretInfo[];
  /** The value an edit, an enable and a disable send back; a stale one answers 409 `Webhooks.Conflict`. */
  version: number;
  /**
   * When the current address was verified, null until it is. Present only when the host turned endpoint verification on
   * (`VerifyEndpoints`, the Tasselli release that contains RFC 0015); absent from an older host's answer and from a host
   * with the option off.
   */
  verifiedAt?: string | null;
}

/** A signing secret as its write answered it. It is shown once and never read again. */
export interface WebhookSecretIssued {
  id: string;
  value: string;
}

/** What a subscription write sends: the endpoint, and the types it selects (`types` empty with `allTypes`). */
export interface WebhookSubscriptionInput {
  url: string;
  types: string[];
  allTypes: boolean;
  description?: string | null;
}

export interface WebhookDelivery {
  id: string;
  messageId: string;
  type: string;
  state: WebhookDeliveryState;
  endReason: WebhookDeliveryEndReason | null;
  attempts: number;
  createdAt: string;
  nextDue: string | null;
  lastClass: WebhookAttemptClass | null;
  lastStatusCode: number | null;
  completedAt: string | null;
}

export interface WebhookAttempt {
  number: number;
  at: string;
  class: WebhookAttemptClass;
  statusCode: number | null;
  durationMilliseconds: number | null;
  /** The start of the receiver's answer, when the host stores it. */
  excerpt: string | null;
}

export interface WebhookDeliveryPage {
  items: WebhookDelivery[];
  /** The `after` value of the next page; null on the last one. */
  nextAfter: string | null;
}

export interface WebhookRecovery {
  inserted: number;
  reset: number;
  skipped: number;
  hasMore: boolean;
}

export interface WebhooksOptions<Product> {
  /** The backend prefix of `MapTasselliWebhooks`. Default `/webhooks`. */
  upstream?: string;
  /**
   * The scope (the tenant) a request manages, from the product's server-side context. Required: there is no default. A
   * value the browser sent (a query parameter) is used only when this callback admits it. Null, undefined, a malformed
   * scope or one under `tasselli:` answers 404 `Bff.RouteRejected` without a backend call. Tasselli's `IWebhookAccess`
   * decides again whether the person may manage it.
   */
  scope: (event: RequestEvent, context: KitContext<Product>) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * The host put a step-up (`RequireTasselliAssurance`) on the `Changes` group of `MapTasselliWebhooks`. `create`,
   * `update`, `rotate` and `recoverAcrossUrlChange` then go through the BFF's `elevation.stepUpWrite`: a held step-up
   * proof travels once in the step-up header, an open elevation window serves a host that allows it, and a refusal answers
   * 409 `Bff.StepUpRequired`, which the browser's step-up dialog answers before the person sends the write again. The scope
   * is asked of `scope` on every send. Default false: these writes go as every other one, and a held proof stays held.
   * Leave it off for a host without a step-up on `Changes`, where a held proof would be spent for nothing. Throws
   * `TypeError` at creation when the BFF's step-up strategy has no header.
   */
  stepUp?: boolean;
  /**
   * The host declared action confirmation (Tasselli 0.37, `RequireTasselliActionConfirmation`) on `Create`, `Update`,
   * `RotateSecret` and `RecoverAcrossUrlChange`. `create`, `update`, `rotate` and `recoverAcrossUrlChange` then go as the
   * ceremony table's `confirm` writes do: the browser sends them with its request id, and asks with `confirmable` for the
   * first send (`X-Tasselli-Action-Expected`, refused with 409 `Bff.ActionConfirmationUnavailable` when the host's state
   * says it cannot challenge). A challenge is held in the context and answered as 403 `Bff.ActionConfirmationRequired`;
   * after `actionConfirmation()` verified it, the same request (the same id, query and body) is sent once more with the
   * ticket. The scope is asked of `scope` on every send, and the method, path, query and body as sent are bound to the
   * request id: a repeat that changes any of them is 409 `Bff.RequestConflict`. The answer, a signing secret included,
   * is never kept: the receipt holds only the outcome, so a repeat after the answer went out is 409
   * `Bff.OneTimeResponseAlreadyDelivered`, and the host answers a ticket it already spent with 409
   * `Bff.ActionAlreadyCompleted`; a lost secret is replaced by a rotation. The challenge's assurance is met at the
   * verification, which carries the step-up proof. Default false. Throws `TypeError` at creation with `stepUp` (on these
   * routes the host's confirmation takes the step-up over), without `actionConfirmation()` in the ceremony table, and when
   * the routes the BFF lists first for these writes are not `confirmable`.
   */
  confirm?: boolean;
}

/** The route handlers; each checks its method and answers 404 `Bff.RouteRejected` for another. Route parameters are `id` and, for `expireSecret`, `secretId`. */
export interface Webhooks {
  /** GET: `{ types: WebhookType[] }`, the types the scope may select. */
  types: RequestHandler;
  /** GET: `{ subscriptions: WebhookSubscription[] }`. */
  list: RequestHandler;
  /** GET: one `WebhookSubscription`. */
  get: RequestHandler;
  /** POST `WebhookSubscriptionInput`: 201 `{ subscription, secret }`. The secret is in this answer only. */
  create: RequestHandler;
  /** PATCH `WebhookSubscriptionInput` and `version`: the `WebhookSubscription`. The URL is always sent. */
  update: RequestHandler;
  /** POST `{ version }`: the `WebhookSubscription`. */
  enable: RequestHandler;
  /** POST `{ version }`: the `WebhookSubscription`. */
  disable: RequestHandler;
  /** DELETE: 204. The subscription goes with its secrets, deliveries and attempts. */
  remove: RequestHandler;
  /** POST: 201 `{ secret }`, a new signing secret; the older ones end after the host's overlap. The secret is in this answer only. */
  rotate: RequestHandler;
  /** DELETE, route parameters `id` and `secretId`: 204. Ends one secret at once; the last live one is refused (409 `Webhooks.LastSecret`). */
  expireSecret: RequestHandler;
  /** POST: 202 `{ deliveryId }`, a ping; the result is read from the delivery log. */
  test: RequestHandler;
  /**
   * POST `{}`: 202 `{ deliveryId }`, a signed challenge the endpoint must echo; the result is read from the delivery log
   * (`GET` the `delivery`), and the subscription becomes active when it is confirmed. The host maps the route only with
   * endpoint verification on (the Tasselli release that contains RFC 0015), and answers 404 before. A BFF whose `routes` do
   * not include `webhookRoutes()` of this version answers 404 `Bff.RouteRejected` itself; 409
   * `Webhooks.TestPending` while a test or a challenge is pending or less than a minute old, `Webhooks.Conflict`
   * for an address already verified.
   */
  verify: RequestHandler;
  /** POST `{ since }` (ISO 8601): `WebhookRecovery`. Never reaches a message older than the last URL change. */
  recover: RequestHandler;
  /** POST `{ since }`: `WebhookRecovery`, across the last URL change. */
  recoverAcrossUrlChange: RequestHandler;
  /** GET `?state=&type=&after=&limit=` (limit 1 to 100, default 50), route parameter `id` of the subscription: a `WebhookDeliveryPage`. */
  deliveries: RequestHandler;
  /** GET, route parameter `id` of the delivery: `{ delivery, attempts }`. */
  delivery: RequestHandler;
  /** POST, route parameter `id` of the delivery: 202 `{}`. */
  redeliver: RequestHandler;
}

const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Tasselli's grammars (NotificationKeys, shared by the webhook types and scopes): a type key and a scope.
const scopePattern = /^[A-Za-z0-9._:/-]{1,200}$/;
const typePattern = /^(?=.{3,160}$)[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/;
// The delivery log's cursor, as the store writes it: the creation ticks, a colon and a 32-digit id.
const cursorPattern = /^[0-9]{1,19}:[0-9a-f]{32}$/;
const limitPattern = /^[1-9][0-9]{0,2}$/;
const instantPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
// "whsec_" and the base64 of 24 to 64 bytes (Standard Webhooks).
const secretPattern = /^whsec_[A-Za-z0-9+/]{32,88}={0,2}$/;
const messageIdPattern = /^[A-Za-z0-9._:-]{1,128}$/;
const controlPattern = /[\p{Cc}\p{Cf}]/u;
const subscriptionStates = new Set<string>(['enabled', 'disabled', 'unverified']);
const disableReasons = new Set<string>(['person', 'failing', 'gone', 'host', 'rejected']);
const deliveryStates = new Set<string>(['pending', 'leased', 'delivered', 'failed']);
const endReasons = new Set<string>(['expired', 'disabled', 'urlChanged', 'attempted', 'unreadable', 'refused', 'unconfirmed', 'collapsed']);
// A word a newer host may add to the three open sets: short camelCase, as Tasselli names its enum values.
const futureWord = /^[a-z][A-Za-z0-9]{0,31}$/;
const attemptClasses = new Set<string>(['delivered', 'gone', 'status', 'timeout', 'unreachable']);
const bodyLimit = 8 * 1024;
const urlLimit = 2048;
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

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) invalid();
  return value;
}

function nullableText(value: unknown, max: number): string | null {
  return value === null || value === undefined ? null : text(value, max);
}

function instant(value: unknown): string {
  if (typeof value !== 'string' || !instantPattern.test(value) || !Number.isFinite(Date.parse(value))) invalid();
  return value;
}

const nullableInstant = (value: unknown): string | null => (value === null || value === undefined ? null : instant(value));

function guid(value: unknown): string {
  if (typeof value !== 'string' || !guidPattern.test(value)) invalid();
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: ReadonlySet<string>): T {
  if (typeof value !== 'string' || !allowed.has(value)) invalid();
  return value as T;
}

/** A value of an open set: a known one as it is, a well-formed unknown one as `unknown`, anything else is not an answer of Tasselli. */
function openOneOf<T extends string>(value: unknown, allowed: ReadonlySet<string>): T | 'unknown' {
  if (typeof value !== 'string' || !futureWord.test(value)) invalid();
  return allowed.has(value) ? (value as T) : 'unknown';
}

function typeKey(value: unknown): string {
  if (typeof value !== 'string' || !typePattern.test(value)) invalid();
  return value;
}

/**
 * The upstream routes of the webhook management under `upstream` (default `/webhooks`). Pass them in
 * `createBff({ routes })`: `createWebhooks` refuses a BFF whose transport would not accept them.
 */
export function webhookRoutes(upstream = '/webhooks'): RouteMatcher[] {
  checkUpstream(upstream);
  const base = upstream.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const scope = 'scope=[A-Za-z0-9._%-]{1,600}';
  const scoped = new RegExp(`^\\?${scope}$`);
  const id = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
  const subscription = `${base}/subscriptions/${id}`;
  const route = (method: RouteMatcher['method'], path: string, extra: Partial<RouteMatcher> = {}): RouteMatcher => ({ method, path: new RegExp(`^${path}$`), query: scoped, ...extra });
  return [
    route('GET', `${base}/types`),
    route('GET', `${base}/subscriptions`),
    route('POST', `${base}/subscriptions`, { confirmable: true }),
    route('GET', subscription),
    route('PATCH', subscription, { confirmable: true }),
    route('DELETE', subscription, { bodyless: true }),
    route('POST', `${subscription}/enable`),
    route('POST', `${subscription}/disable`),
    route('POST', `${subscription}/secrets`, { confirmable: true }),
    route('DELETE', `${subscription}/secrets/${id}`, { bodyless: true }),
    route('POST', `${subscription}/test`),
    route('POST', `${subscription}/verify`),
    route('POST', `${subscription}/recover`),
    route('POST', `${subscription}/recover-across-url-change`, { confirmable: true }),
    route('GET', `${subscription}/deliveries`, { query: new RegExp(`^\\?${scope}(?:&state=(?:pending|leased|delivered|failed))?(?:&type=[a-z0-9._-]{3,160})?(?:&after=[0-9]{1,19}%3A[0-9a-f]{32})?(?:&limit=[1-9][0-9]{0,2})?$`) }),
    route('GET', `${base}/deliveries/${id}`),
    route('POST', `${base}/deliveries/${id}/redeliver`),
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

const readBody = (request: Request) => readJsonBody(request, bodyLimit);

function onlyMembers(body: Record<string, unknown> | undefined, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!body) badInput();
  const names = Object.keys(body);
  if (required.some((name) => !Object.hasOwn(body, name)) || names.some((name) => !required.includes(name) && !optional.includes(name))) badInput();
  return body;
}

function versionOf(value: unknown): number {
  if (!isInteger(value, 0, Number.MAX_SAFE_INTEGER)) badInput();
  return value;
}

/** The browser's subscription fields, checked for shape only: Tasselli decides whether the URL and the types are acceptable. */
function subscriptionBody(body: Record<string, unknown> | undefined, withVersion: boolean): Record<string, unknown> {
  const members = onlyMembers(body, withVersion ? ['url', 'types', 'allTypes', 'version'] : ['url', 'types', 'allTypes'], ['description']);
  const { url, types, allTypes, description } = members;
  if (typeof url !== 'string' || url.length < 1 || url.length > urlLimit || controlPattern.test(url) || /\s/.test(url)) badInput();
  if (!Array.isArray(types) || types.length > 100 || !types.every((item) => typeof item === 'string' && typePattern.test(item))) badInput();
  if (typeof allTypes !== 'boolean' || (allTypes && types.length > 0)) badInput();
  if (description !== undefined && description !== null && (typeof description !== 'string' || description.length > 200 || controlPattern.test(description))) badInput();
  return { url, types, allTypes, description: description ?? null, ...(withVersion ? { version: versionOf(members.version) } : {}) };
}

function secretInfo(value: unknown): WebhookSecretInfo {
  if (!isObject(value)) invalid();
  return { id: guid(value.id), createdAt: instant(value.createdAt), expiresAt: nullableInstant(value.expiresAt) };
}

function subscription(value: unknown): WebhookSubscription {
  if (!isObject(value)) invalid();
  if (!Array.isArray(value.types) || value.types.length > 100 || !Array.isArray(value.secrets) || value.secrets.length > 8) invalid();
  if (typeof value.allTypes !== 'boolean') invalid();
  if (!isInteger(value.version, 0, Number.MAX_SAFE_INTEGER)) invalid();
  const url = text(value.url, urlLimit);
  try {
    if (!/^https?:$/.test(new URL(url).protocol)) invalid();
  } catch {
    invalid();
  }
  const reason = value.disabledReason;
  const description = nullableText(value.description, 200);
  if (description !== null && controlPattern.test(description)) invalid();
  return {
    id: guid(value.id),
    url,
    types: value.types.map(typeKey),
    allTypes: value.allTypes,
    description,
    state: openOneOf<WebhookSubscriptionState>(value.state, subscriptionStates),
    disabledReason: reason === null || reason === undefined ? null : openOneOf<WebhookDisableReason>(reason, disableReasons),
    createdAt: instant(value.createdAt),
    urlChangedAt: instant(value.urlChangedAt),
    failingSince: nullableInstant(value.failingSince),
    pausedUntil: nullableInstant(value.pausedUntil),
    secrets: value.secrets.map(secretInfo),
    version: value.version,
    // Absent stays absent: it tells the page whether the host verifies endpoints at all.
    ...(Object.hasOwn(value, 'verifiedAt') ? { verifiedAt: nullableInstant(value.verifiedAt) } : {}),
  };
}

function secret(value: unknown): WebhookSecretIssued {
  if (!isObject(value) || typeof value.value !== 'string' || !secretPattern.test(value.value)) invalid();
  return { id: guid(value.id), value: value.value };
}

function typeList(data: unknown): { types: WebhookType[] } {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.types) || value.types.length > 1000) invalid();
  return {
    types: value.types.map((entry) => {
      if (!isObject(entry) || typeof entry.deprecated !== 'boolean') invalid();
      const example = entry.example ?? null;
      if (example !== null && JSON.stringify(example).length > 8192) invalid();
      const replacedBy = entry.replacedBy;
      return { key: typeKey(entry.key), description: text(entry.description, 1000), example, deprecated: entry.deprecated, replacedBy: replacedBy === null || replacedBy === undefined ? null : typeKey(replacedBy) };
    }),
  };
}

function subscriptionList(data: unknown): { subscriptions: WebhookSubscription[] } {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.subscriptions) || value.subscriptions.length > 1000) invalid();
  return { subscriptions: value.subscriptions.map(subscription) };
}

function created(data: unknown): { subscription: WebhookSubscription; secret: WebhookSecretIssued } {
  const value = envelopeValue(data);
  if (!isObject(value)) invalid();
  return { subscription: subscription(value.subscription), secret: secret(value.secret) };
}

function rotated(data: unknown): { secret: WebhookSecretIssued } {
  const value = envelopeValue(data);
  if (!isObject(value)) invalid();
  return { secret: secret(value.secret) };
}

function testStarted(data: unknown): { deliveryId: string } {
  const value = envelopeValue(data);
  if (!isObject(value)) invalid();
  return { deliveryId: guid(value.deliveryId) };
}

function count(value: unknown): number {
  if (!isInteger(value, 0, 1_000_000)) invalid();
  return value;
}

function recovery(data: unknown): WebhookRecovery {
  const value = envelopeValue(data);
  if (!isObject(value) || typeof value.hasMore !== 'boolean') invalid();
  return { inserted: count(value.inserted), reset: count(value.reset), skipped: count(value.skipped), hasMore: value.hasMore };
}

function delivery(value: unknown): WebhookDelivery {
  if (!isObject(value) || typeof value.messageId !== 'string' || !messageIdPattern.test(value.messageId)) invalid();
  const { endReason, lastClass, lastStatusCode } = value;
  if (!isInteger(value.attempts, 0, 100_000)) invalid();
  if (lastStatusCode !== null && lastStatusCode !== undefined && !isInteger(lastStatusCode, 0, 999)) invalid();
  return {
    id: guid(value.id),
    messageId: value.messageId,
    type: typeKey(value.type),
    state: oneOf<WebhookDeliveryState>(value.state, deliveryStates),
    endReason: endReason === null || endReason === undefined ? null : openOneOf<WebhookDeliveryEndReason>(endReason, endReasons),
    attempts: value.attempts,
    createdAt: instant(value.createdAt),
    nextDue: nullableInstant(value.nextDue),
    lastClass: lastClass === null || lastClass === undefined ? null : oneOf<WebhookAttemptClass>(lastClass, attemptClasses),
    lastStatusCode: lastStatusCode ?? null,
    completedAt: nullableInstant(value.completedAt),
  };
}

function deliveryPage(data: unknown): WebhookDeliveryPage {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.items) || value.items.length > 100) invalid();
  const next = value.nextAfter;
  if (next !== null && next !== undefined && (typeof next !== 'string' || !cursorPattern.test(next))) invalid();
  return { items: value.items.map(delivery), nextAfter: next ?? null };
}

function deliveryDetail(data: unknown): { delivery: WebhookDelivery; attempts: WebhookAttempt[] } {
  const value = envelopeValue(data);
  if (!isObject(value) || !Array.isArray(value.attempts) || value.attempts.length > 1000) invalid();
  return {
    delivery: delivery(value.delivery),
    attempts: value.attempts.map((entry) => {
      if (!isObject(entry) || !isInteger(entry.number, 1, 100_000)) invalid();
      const { statusCode, durationMilliseconds } = entry;
      if (statusCode !== null && statusCode !== undefined && !isInteger(statusCode, 0, 999)) invalid();
      if (durationMilliseconds !== null && durationMilliseconds !== undefined && !isInteger(durationMilliseconds, 0, 3_600_000)) invalid();
      return { number: entry.number, at: instant(entry.at), class: oneOf<WebhookAttemptClass>(entry.class, attemptClasses), statusCode: statusCode ?? null, durationMilliseconds: durationMilliseconds ?? null, excerpt: nullableText(entry.excerpt, 1024) };
    }),
  };
}

type Verb = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/**
 * The webhook management routes for one `createBff`. Throws `TypeError` at creation without a `scope` callback, for an
 * invalid `upstream`, and when the BFF's routes do not include `webhookRoutes(upstream)`.
 */
export function createWebhooks<Product, State = unknown>(bff: Bff<Product, State>, options: WebhooksOptions<Product>): Webhooks {
  const internals = bffInternals.get(bff);
  if (!internals) throw new TypeError('createWebhooks needs the BFF that createBff returned.');
  if (!options || typeof options.scope !== 'function') throw new TypeError('createWebhooks needs scope, the callback that names the scope of a request.');
  if (options.stepUp !== undefined && typeof options.stepUp !== 'boolean') throw new TypeError('stepUp is true or false.');
  if (options.confirm !== undefined && typeof options.confirm !== 'boolean') throw new TypeError('confirm is true or false.');
  if (options.confirm === true && options.stepUp === true) throw new TypeError('confirm and stepUp exclude each other: the host\'s confirmation asks for the step-up at the verification.');
  const upstream = options.upstream ?? '/webhooks';
  checkUpstream(upstream);
  const sampleId = '00000000-0000-0000-0000-000000000000';
  // Every call the routes make, as the transport would match it: a missing route would only fail at request time. `verify`
  // is left out: a host maps it only with endpoint verification on, so a BFF whose routes predate it still starts, and the
  // transport answers 404 `Bff.RouteRejected` for it.
  const samples: Array<[RouteMatcher['method'], string, string]> = [
    ['GET', `${upstream}/types`, '?scope=a%3Ab'],
    ['GET', `${upstream}/subscriptions`, '?scope=a%3Ab'],
    ['POST', `${upstream}/subscriptions`, '?scope=a'],
    ['GET', `${upstream}/subscriptions/${sampleId}`, '?scope=a'],
    ['PATCH', `${upstream}/subscriptions/${sampleId}`, '?scope=a'],
    ['DELETE', `${upstream}/subscriptions/${sampleId}`, '?scope=a'],
    ['POST', `${upstream}/subscriptions/${sampleId}/enable`, '?scope=a'],
    ['POST', `${upstream}/subscriptions/${sampleId}/disable`, '?scope=a'],
    ['POST', `${upstream}/subscriptions/${sampleId}/secrets`, '?scope=a'],
    ['DELETE', `${upstream}/subscriptions/${sampleId}/secrets/${sampleId}`, '?scope=a'],
    ['POST', `${upstream}/subscriptions/${sampleId}/test`, '?scope=a'],
    ['POST', `${upstream}/subscriptions/${sampleId}/recover`, '?scope=a'],
    ['POST', `${upstream}/subscriptions/${sampleId}/recover-across-url-change`, '?scope=a'],
    ['GET', `${upstream}/subscriptions/${sampleId}/deliveries`, '?scope=a%3Ab&state=failed&type=a.b&after=123%3A00000000000000000000000000000000&limit=100'],
    ['GET', `${upstream}/deliveries/${sampleId}`, '?scope=a'],
    ['POST', `${upstream}/deliveries/${sampleId}/redeliver`, '?scope=a'],
  ];
  for (const [method, path, query] of samples) {
    if (!internals.routes.some((route) => route.method === method && route.path.test(path) && route.query?.test(query) === true)) {
      throw new TypeError(`The BFF does not accept ${method} ${path}: add webhookRoutes(${JSON.stringify(upstream)}) to the routes of createBff.`);
    }
  }
  const { session, layer, elevation } = bff;
  const stepUp = options.stepUp === true;
  const confirms = options.confirm === true ? confirmedWrites.get(bff.ceremonies) : undefined;
  if (options.confirm === true) {
    if (!confirms?.verifies) throw new TypeError('confirm needs the verification entry: add actionConfirmation() to the ceremony table.');
    // The write's key, guard and ticket go only to a route marked confirmable; the first route the BFF matches is the one used.
    for (const [method, path, query] of samples.filter(([method, path]) => method !== 'GET' && method !== 'DELETE' && (/\/subscriptions$/.test(path) || method === 'PATCH' || /\/(?:secrets|recover-across-url-change)$/.test(path)))) {
      if (!internals.routes.find((route) => route.method === method && route.path.test(path) && route.query?.test(query) === true)?.confirmable) {
        throw new TypeError(`confirm needs ${method} ${path} listed as confirmable: list webhookRoutes(${JSON.stringify(upstream)}) before any other route for it.`);
      }
    }
  }
  // The changes send the proof in the header; without one the step-up write would spend the proof and answer 503.
  if (stepUp && elevation.strategy.header === null) throw new TypeError('stepUp needs a step-up strategy with a header.');
  const strategy = session.strategy;

  function signedIn(event: RequestEvent, context: KitContext<Product>) {
    const facts = strategy.inspect(event, context);
    if (facts.accessExpiresAt === null && !facts.refreshable) throw new AppError('Bff.SignInRequired', 401);
  }

  async function scopeQuery(event: RequestEvent, context: KitContext<Product>): Promise<string> {
    return `?scope=${encodeURIComponent(checkedScope(await options.scope(event, context)))}`;
  }

  // A confirmed change runs under the lock the ceremonies hold, as the verification of its challenge does.
  function route(method: Verb, what: string, action: (event: RequestEvent, context: KitContext<Product>) => Promise<Response>, confirmed = false): RequestHandler {
    const open = confirmed && confirms ? (event: RequestEvent, run: (context: KitContext<Product>) => Promise<Response>) => confirms.withContext(event, run as (context: KitContext<unknown>) => Promise<Response>) : layer.withContext.bind(layer);
    return async (event) => {
      try {
        // SvelteKit hands a HEAD to the GET export and drops the body.
        const asked = event.request.method;
        if (asked !== method && !(method === 'GET' && asked === 'HEAD')) rejected();
        return await open(event, async (context) => {
          if (method !== 'GET') session.admitWrite(event, context);
          signedIn(event, context);
          return action(event, context);
        });
      } catch (error) {
        // The name of the failure and the trace id only: a body may hold a URL with a token or a secret.
        if (!(error instanceof AppError)) console.error(`[trace ${visibleTraceId((event.locals as TraceLocals).trace) ?? 'unknown'}] Webhook ${what} failed: ${error instanceof Error ? error.name : 'unknown'}`);
        return errorResponse(error, event);
      }
    };
  }

  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: noStore });
  const done = () => new Response(null, { status: 204, headers: { 'cache-control': 'private, no-store' } });

  function identifier(event: RequestEvent, name = 'id'): string {
    const value = event.params[name];
    if (typeof value !== 'string' || !guidPattern.test(value)) rejected();
    return value;
  }

  async function read<T>(event: RequestEvent, context: KitContext<Product>, path: string, parse: (data: unknown) => T, extra = ''): Promise<T> {
    const query = (await scopeQuery(event, context)) + extra;
    const result = await session.call(event, context, path, { query, parse });
    return result.data as T;
  }

  async function write<T>(event: RequestEvent, context: KitContext<Product>, method: 'POST' | 'PATCH' | 'DELETE', path: string, body: Record<string, unknown> | undefined, parse: (data: unknown) => T): Promise<T> {
    const query = await scopeQuery(event, context);
    const result = await session.authenticatedUpstream(event, context, path, { method, query, ...(body === undefined ? {} : { body }) });
    return parse(result.data);
  }

  // A write of the Changes group. With `stepUp` the proof goes in the header (a route without an elevation window still
  // takes it); the answer is parsed and returned, never kept. Without it, the plain write above.
  async function change<T>(event: RequestEvent, context: KitContext<Product>, method: 'POST' | 'PATCH', path: string, body: Record<string, unknown>, parse: (data: unknown) => T): Promise<T> {
    if (confirms) {
      // The scope and the body are built here once; the digest of the receipt binds them to the request id.
      const query = await scopeQuery(event, context);
      let result: Awaited<ReturnType<typeof confirms.send>>;
      try {
        result = await confirms.send(event, context as KitContext<unknown>, { method, path, query, body: JSON.stringify(body) });
      } catch (error) {
        // The confirmation filter answers a scope the person may not manage, or an unknown id, with an empty 404.
        if (error instanceof AppError && error.source === 'backend' && error.status === 404 && error.code === 'Backend.RequestFailed') throw new AppError('Webhooks.NotFound', 404, { source: 'backend' });
        throw error;
      }
      return parse(result.data);
    }
    if (!stepUp) return write(event, context, method, path, body, parse);
    const query = await scopeQuery(event, context);
    const result = await elevation.stepUpWrite(event, context, path, body, { method, query, fresh: true });
    return parse(result.data);
  }

  const subscriptionPath = (event: RequestEvent) => `${upstream}/subscriptions/${identifier(event)}`;
  const emptyBody = async (event: RequestEvent) => void onlyMembers((await readBody(event.request)) ?? {}, []);

  async function recoverWith(event: RequestEvent, context: KitContext<Product>, suffix: 'recover' | 'recover-across-url-change') {
    const path = subscriptionPath(event);
    const body = onlyMembers(await readBody(event.request), ['since']);
    const since = typeof body.since === 'string' && instantPattern.test(body.since) ? Date.parse(body.since) : Number.NaN;
    if (!Number.isFinite(since) || since < 0 || since > 8.64e15) badInput();
    const sent = { since: new Date(since).toISOString() };
    return reply(suffix === 'recover' ? await write(event, context, 'POST', `${path}/${suffix}`, sent, recovery) : await change(event, context, 'POST', `${path}/${suffix}`, sent, recovery));
  }

  async function toggle(event: RequestEvent, context: KitContext<Product>, verb: 'enable' | 'disable') {
    const path = subscriptionPath(event);
    const body = onlyMembers(await readBody(event.request), ['version']);
    return reply(await write(event, context, 'POST', `${path}/${verb}`, { version: versionOf(body.version) }, (data) => subscription(envelopeValue(data))));
  }

  return Object.freeze({
    types: route('GET', 'type list', async (event, context) => reply(await read(event, context, `${upstream}/types`, typeList))),
    list: route('GET', 'subscription list', async (event, context) => reply(await read(event, context, `${upstream}/subscriptions`, subscriptionList))),
    get: route('GET', 'subscription read', async (event, context) => reply(await read(event, context, subscriptionPath(event), (data) => subscription(envelopeValue(data))))),
    create: route('POST', 'subscription create', async (event, context) => {
      const body = subscriptionBody(await readBody(event.request), false);
      return reply(await change(event, context, 'POST', `${upstream}/subscriptions`, body, created), 201);
    }, true),
    update: route('PATCH', 'subscription update', async (event, context) => {
      const path = subscriptionPath(event);
      const body = subscriptionBody(await readBody(event.request), true);
      return reply(await change(event, context, 'PATCH', path, body, (data) => subscription(envelopeValue(data))));
    }, true),
    enable: route('POST', 'subscription enable', (event, context) => toggle(event, context, 'enable')),
    disable: route('POST', 'subscription disable', (event, context) => toggle(event, context, 'disable')),
    remove: route('DELETE', 'subscription delete', async (event, context) => {
      await write(event, context, 'DELETE', subscriptionPath(event), undefined, () => undefined);
      return done();
    }),
    rotate: route('POST', 'secret rotation', async (event, context) => {
      const path = subscriptionPath(event);
      await emptyBody(event);
      return reply(await change(event, context, 'POST', `${path}/secrets`, {}, rotated), 201);
    }, true),
    expireSecret: route('DELETE', 'secret expiry', async (event, context) => {
      const path = `${subscriptionPath(event)}/secrets/${identifier(event, 'secretId')}`;
      await write(event, context, 'DELETE', path, undefined, () => undefined);
      return done();
    }),
    test: route('POST', 'ping', async (event, context) => {
      const path = subscriptionPath(event);
      await emptyBody(event);
      return reply(await write(event, context, 'POST', `${path}/test`, {}, testStarted), 202);
    }),
    verify: route('POST', 'endpoint verification', async (event, context) => {
      const path = subscriptionPath(event);
      await emptyBody(event);
      return reply(await write(event, context, 'POST', `${path}/verify`, {}, testStarted), 202);
    }),
    recover: route('POST', 'recovery', (event, context) => recoverWith(event, context, 'recover')),
    recoverAcrossUrlChange: route('POST', 'recovery across a URL change', (event, context) => recoverWith(event, context, 'recover-across-url-change'), true),
    deliveries: route('GET', 'delivery log', async (event, context) => {
      const path = `${subscriptionPath(event)}/deliveries`;
      const params = event.url.searchParams;
      for (const name of ['state', 'type', 'after', 'limit']) if (params.getAll(name).length > 1) badInput();
      const state = params.get('state');
      const type = params.get('type');
      const after = params.get('after');
      const limit = params.get('limit');
      if (state !== null && !deliveryStates.has(state)) badInput();
      if (type !== null && !typePattern.test(type)) badInput();
      if (after !== null && !cursorPattern.test(after)) badInput();
      if (limit !== null && (!limitPattern.test(limit) || Number(limit) > 100)) badInput();
      const extra = (state === null ? '' : `&state=${state}`) + (type === null ? '' : `&type=${encodeURIComponent(type)}`) + (after === null ? '' : `&after=${encodeURIComponent(after)}`) + (limit === null ? '' : `&limit=${limit}`);
      return reply(await read(event, context, path, deliveryPage, extra));
    }),
    delivery: route('GET', 'delivery read', async (event, context) => reply(await read(event, context, `${upstream}/deliveries/${identifier(event)}`, deliveryDetail))),
    redeliver: route('POST', 'redelivery', async (event, context) => {
      const path = `${upstream}/deliveries/${identifier(event)}/redeliver`;
      await emptyBody(event);
      await write(event, context, 'POST', path, {}, () => undefined);
      return reply({}, 202);
    }),
  });
}
