import { sameAccessibility, type AccessibilityOverrides, type AccessibilityRecord } from './accessibility-model.ts';
import type { AccountAccessibilityDraft } from './accessibility-storage.ts';

/** Where an edit goes: only the device, the account, the account for this session only, or a disagreement to settle. */
export type AccessibilityMode = 'device' | 'account' | 'session-only' | 'mismatch';

export type AccessibilityExecution<T> = { accepted: true; value: T } | { accepted: false };

export interface AccessibilityTimers {
  setTimeout(callback: () => void, delay: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface AccessibilityControllerOptions {
  /** The wait between the last edit and the save, in milliseconds. Default 600. */
  delay?: number;
  /** Replaces the global timers, for tests. */
  timers?: AccessibilityTimers;
}

/**
 * Serializes the account saves of one person: a debounced schedule and one save in flight. A person change, a mode
 * change away from `account` or `dispose` makes every pending and running save stale, so a late answer never reaches
 * a different person.
 */
export class AccessibilityController {
  #owner: string | undefined;
  #mode: AccessibilityMode = 'device';
  #generation = 0;
  #active: number | undefined;
  #timer: unknown;
  readonly #delay: number;
  readonly #timers: AccessibilityTimers;

  constructor(options: AccessibilityControllerOptions = {}) {
    this.#delay = options.delay ?? 600;
    this.#timers = options.timers ?? {
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
  }

  /** Binds the controller to a person (`undefined` when signed out) and the mode edits go to. */
  bind(owner: string | undefined, mode: AccessibilityMode): void {
    if (this.#owner !== owner) {
      this.invalidate();
      this.#owner = owner;
    }
    this.setMode(mode);
  }

  setMode(mode: AccessibilityMode): void {
    this.#mode = mode;
    if (mode !== 'account') this.cancelScheduled();
  }

  /**
   * What to do with the answer of an account read: `ready` keeps going, `preserve` keeps what is shown while the
   * account is out of reach, `clear` drops everything account-bound because the session ended.
   */
  accessStatus(status: 'ready' | 'unavailable' | 'unauthenticated'): 'ready' | 'preserve' | 'clear' {
    if (status === 'unavailable') return 'preserve';
    if (status === 'unauthenticated') {
      this.invalidate();
      this.#owner = undefined;
      this.#mode = 'device';
      return 'clear';
    }
    return 'ready';
  }

  /** Runs `action` after the delay unless something newer arrives. Returns false when nothing was scheduled. */
  schedule(owner: string, action: () => void): boolean {
    if (this.#owner !== owner || this.#mode !== 'account') return false;
    this.cancelScheduled();
    const generation = this.#generation;
    this.#timer = this.#timers.setTimeout(() => {
      this.#timer = undefined;
      if (this.#generation === generation && this.#owner === owner && this.#mode === 'account') action();
    }, this.#delay);
    return true;
  }

  cancelScheduled(): void {
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Runs one save. Refused while another runs, for another person, or outside `account` mode. */
  async execute<T>(owner: string, operation: () => Promise<T>): Promise<AccessibilityExecution<T>> {
    if (this.#owner !== owner || this.#mode !== 'account' || this.#active !== undefined) return { accepted: false };
    const generation = ++this.#generation;
    this.#active = generation;
    this.cancelScheduled();
    const current = () => this.#generation === generation && this.#owner === owner && this.#mode === 'account';
    try {
      const value = await operation();
      return current() ? { accepted: true, value } : { accepted: false };
    } catch (error) {
      if (current()) throw error;
      return { accepted: false };
    } finally {
      if (this.#active === generation) this.#active = undefined;
    }
  }

  invalidate(): void {
    this.#generation++;
    this.#active = undefined;
    this.cancelScheduled();
  }

  dispose(): void {
    this.invalidate();
    this.#owner = undefined;
    this.#mode = 'device';
  }
}

/** Whether a stored draft is still waiting, and whether it was made on a revision the account has moved past. */
export function accessibilityDraftState(
  draft: AccountAccessibilityDraft | undefined,
  record: AccessibilityRecord,
  backendPending = false,
): { pending: boolean; conflict: boolean } {
  if (!draft) return { pending: backendPending, conflict: false };
  const differs = !sameAccessibility(draft.overrides, record.overrides);
  return { pending: backendPending || differs || draft.baseRevision !== record.revision, conflict: differs && draft.baseRevision !== record.revision };
}

/** After a recovered write: whether the person changed something while it was in flight. */
export function recoveredAccessibilityState(acknowledged: AccessibilityRecord, current: AccessibilityOverrides) {
  return { hasNewer: !sameAccessibility(acknowledged.overrides, current), overrides: current };
}

/** What an edit needs: nothing, a debounced save, or a new save once the one in flight ends. */
export function accessibilityEditPlan(current: AccessibilityOverrides, record: AccessibilityRecord | undefined, busy: boolean) {
  const differs = !record || !sameAccessibility(current, record.overrides);
  if (busy) return { pending: true, resave: true, schedule: false, acknowledged: false };
  return differs
    ? { pending: true, resave: false, schedule: true, acknowledged: false }
    : { pending: false, resave: false, schedule: false, acknowledged: true };
}

/** What to do after a failed save, given the account's record as read again. */
export function accessibilityRetryPlan(
  record: AccessibilityRecord,
  draft: AccountAccessibilityDraft | undefined,
  current: AccessibilityOverrides,
  serverPending: boolean,
  knownBaseRevision?: number,
): 'recover' | 'acknowledged' | 'conflict' | 'retry' {
  if (serverPending) return 'recover';
  if (sameAccessibility(current, record.overrides)) return 'acknowledged';
  const base = draft?.baseRevision ?? knownBaseRevision;
  if (base !== undefined && base !== record.revision) return 'conflict';
  return 'retry';
}
