import {
  accessibilityOverrides,
  accessibilityRecord,
  sameAccessibility,
  type AccessibilityOverrides,
  type AccessibilityRecord,
} from './accessibility-model.ts';

export interface AccountPreferencesUpdate {
  /** The revision of the record the change was made on. The store refuses the write when it moved on. */
  expectedRevision: number;
  overrides: AccessibilityOverrides;
}

/**
 * The port a product implements against its own API to keep the preferences with the person's account. Without it the
 * preferences stay on the device. Answers are validated by the Kit, so a port may return the parsed body as is.
 * Failures are thrown as `AccountPreferencesError`; any other throw counts as `unavailable`.
 */
export interface AccountPreferences {
  /** The saved record, and optionally a write the product's server accepted but did not acknowledge yet. */
  read(): Promise<{ record: unknown; pending?: { expectedRevision: number; overrides: unknown } }>;
  /** Saves the overrides and answers the new record. */
  write(update: AccountPreferencesUpdate): Promise<unknown>;
}

export type AccountPreferencesFailure = 'conflict' | 'unauthenticated' | 'unavailable';

/** How a port reports a failure. `rate-limited` is `unavailable` with `retryAfterSeconds`. */
export class AccountPreferencesError extends Error {
  readonly kind: AccountPreferencesFailure;
  readonly retryAfterSeconds: number | undefined;

  constructor(kind: AccountPreferencesFailure, options: { retryAfterSeconds?: number } = {}) {
    super(`Account preferences: ${kind}`);
    this.name = 'AccountPreferencesError';
    this.kind = kind;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export type AccessibilityScreen =
  | { status: 'ready'; record: AccessibilityRecord; pending?: { expectedRevision: number; overrides: AccessibilityOverrides } }
  | { status: 'unavailable'; retryAt?: number }
  | { status: 'unauthenticated' };

export type AccountSave =
  | { status: 'saved'; record: AccessibilityRecord }
  | { status: 'conflict' }
  | { status: 'unauthenticated' }
  | { status: 'unavailable'; retryAt?: number };

function failure(error: unknown, now: () => number): { status: 'conflict' } | { status: 'unauthenticated' } | { status: 'unavailable'; retryAt?: number } {
  if (error instanceof AccountPreferencesError) {
    if (error.kind === 'conflict') return { status: 'conflict' };
    if (error.kind === 'unauthenticated') return { status: 'unauthenticated' };
    const seconds = error.retryAfterSeconds;
    return seconds !== undefined && Number.isFinite(seconds) && seconds > 0
      ? { status: 'unavailable', retryAt: now() + Math.min(seconds, 300) * 1000 }
      : { status: 'unavailable' };
  }
  return { status: 'unavailable' };
}

/** Reads and validates the saved record. A malformed answer is `unavailable`, never trusted. */
export async function readAccountPreferences(port: AccountPreferences, now: () => number = Date.now): Promise<AccessibilityScreen> {
  try {
    const answer = await port.read();
    const record = accessibilityRecord(answer.record);
    if (!answer.pending) return { status: 'ready', record };
    const pending = answer.pending;
    if (!Number.isSafeInteger(pending.expectedRevision) || pending.expectedRevision < 0) return { status: 'unavailable' };
    return { status: 'ready', record, pending: { expectedRevision: pending.expectedRevision, overrides: accessibilityOverrides(pending.overrides) } };
  } catch (error) {
    const result = failure(error, now);
    return result.status === 'conflict' ? { status: 'unavailable' } : result;
  }
}

/**
 * Saves overrides made on `record`. Overrides equal to the record's are not sent. An answer is accepted only when its
 * revision moved past the one the write was based on and it carries the overrides that were sent, so a backend that
 * ignores or alters the write cannot make the page believe it was saved.
 */
export async function writeAccountPreferences(
  port: AccountPreferences,
  record: AccessibilityRecord,
  overrides: AccessibilityOverrides,
  now: () => number = Date.now,
): Promise<AccountSave> {
  let next: AccessibilityOverrides;
  try {
    next = accessibilityOverrides(overrides);
  } catch {
    return { status: 'unavailable' };
  }
  if (sameAccessibility(record.overrides, next)) return { status: 'saved', record };
  try {
    const saved = accessibilityRecord(await port.write({ expectedRevision: record.revision, overrides: next }));
    if (saved.revision <= record.revision || !sameAccessibility(saved.overrides, next)) return { status: 'unavailable' };
    return { status: 'saved', record: saved };
  } catch (error) {
    return failure(error, now);
  }
}
