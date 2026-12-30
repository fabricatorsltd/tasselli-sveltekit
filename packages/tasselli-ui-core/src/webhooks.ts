// The webhook management screen's types and helpers: the shapes the BFF answers (`createWebhooks` of
// `@tasselli/sveltekit-bff/webhooks`), the part of the presentation client the screen calls, and the catalog key of each
// recovery period. Plain TypeScript; it loads on the server and in workerd. The words for a refusal (`Webhooks.*`) are in
// the provider's error messages.
import type { KitMessageKey } from './messages.js';

// `unverified`, `host`, `rejected`, `refused`, `unconfirmed` and `collapsed` come with Tasselli 0.38.0
// (RFC 0015); `unknown` is what the BFF answers for a value it does not know yet.
export type WebhookSubscriptionState = 'enabled' | 'disabled' | 'unverified' | 'unknown';
export type WebhookDisableReason = 'person' | 'failing' | 'gone' | 'host' | 'rejected' | 'unknown';
export type WebhookDeliveryState = 'pending' | 'leased' | 'delivered' | 'failed';
export type WebhookDeliveryEndReason = 'expired' | 'disabled' | 'urlChanged' | 'attempted' | 'unreadable' | 'refused' | 'unconfirmed' | 'collapsed' | 'unknown';
export type WebhookAttemptClass = 'delivered' | 'gone' | 'status' | 'timeout' | 'unreachable';

/** An action of the webhook screen, named as the handler of `createWebhooks` that serves it. `deliveries` is the log, with the details of a delivery. */
export type WebhookAction =
  | 'create'
  | 'update'
  | 'enable'
  | 'disable'
  | 'remove'
  | 'rotate'
  | 'expireSecret'
  | 'test'
  | 'verify'
  | 'recover'
  | 'recoverAcrossUrlChange'
  | 'deliveries'
  | 'redeliver';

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
  id: string;
  /** ISO 8601. */
  createdAt: string;
  /** When the secret stops signing; null while it has no end. */
  expiresAt: string | null;
}

export interface WebhookSubscription {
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
  /** Sent back by an edit, an enable and a disable. */
  version: number;
  /** When the address was verified, null until it is; absent when the host does not verify endpoints. */
  verifiedAt?: string | null;
}

/** A signing secret, as the answer of the write that made it holds it. It is never read again. */
export interface WebhookSecretIssued {
  id: string;
  value: string;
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
  excerpt: string | null;
}

export interface WebhookDeliveryPage {
  items: WebhookDelivery[];
  nextAfter: string | null;
}

export interface WebhookRecovery {
  inserted: number;
  reset: number;
  skipped: number;
  hasMore: boolean;
}

/**
 * The part of the presentation client (`createClient()` of `/client`) the webhook screen calls; the client satisfies it
 * as is. `get` takes the full path, `apiBase` included; `operation` adds `apiBase` itself and sends the CSRF token.
 * The BFF's answers are the body itself, with no `state` and `value` around it.
 */
export interface WebhookClient {
  get<T>(path: string, init?: { signal?: AbortSignal }): Promise<T>;
  /** `confirmable` asks the BFF for the first send of a confirmed change (`confirm`). */
  operation(path: string, body?: unknown, options?: { method?: 'POST' | 'PATCH' | 'DELETE'; confirmable?: boolean }): Promise<unknown>;
}

/** The query of a request for a scope: `?scope=` when one is given, else none, and the product's callback picks. */
export function webhookQuery(scope: string | undefined, extra: Record<string, string | undefined> = {}): string {
  const params = new URLSearchParams();
  if (scope !== undefined) params.set('scope', scope);
  for (const [name, value] of Object.entries(extra)) if (value !== undefined) params.set(name, value);
  const text = params.toString();
  return text ? `?${text}` : '';
}

/** The periods a recovery offers, in milliseconds, with the catalog key of each. The longest is Tasselli's default retention (14 days). */
export const webhookRecoveryPeriods: ReadonlyArray<{ id: string; milliseconds: number; key: KitMessageKey }> = Object.freeze([
  { id: 'hour', milliseconds: 3_600_000, key: 'kit.webhooks.period_hour' },
  { id: 'day', milliseconds: 86_400_000, key: 'kit.webhooks.period_day' },
  { id: 'week', milliseconds: 7 * 86_400_000, key: 'kit.webhooks.period_week' },
  { id: 'fortnight', milliseconds: 14 * 86_400_000, key: 'kit.webhooks.period_fortnight' },
]);
