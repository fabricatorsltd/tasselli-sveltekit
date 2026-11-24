import { isInstant } from './time.ts';
import {
  accessibilityOverrides,
  accessibilityRecord,
  canonicalAccessibility,
  deviceAccessibilityRecord,
  sameAccessibility,
  type AccessibilityOverrides,
  type AccessibilityRecord,
  type DeviceAccessibilityRecord,
} from './accessibility-model.ts';

/** The slice of `Storage` the device store uses. `localStorage` fits; so does a fake in a test. */
export type AccessibilityStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** The person a cached account value belongs to. A value is only read back for the owner that wrote it. */
export interface AccessibilityOwner {
  userId: string;
  sessionId: string;
}

export interface AccountAccessibilityCache {
  owner: AccessibilityOwner;
  record: AccessibilityRecord;
}

/** A change made while the account copy was out of reach or not yet saved. */
export interface AccountAccessibilityDraft {
  owner: AccessibilityOwner;
  baseRevision: number;
  overrides: AccessibilityOverrides;
  mode: 'session-only' | 'account';
  updatedAt: string;
}

export interface AccessibilityHydration {
  source: 'account' | 'device';
  overrides: AccessibilityOverrides;
  /** The device and the account disagree and the person has not chosen the account yet. */
  mismatch: boolean;
}

export interface AccessibilityStorageOptions {
  /** Prefix of every key, which becomes `<prefix>.device.v1`, `<prefix>.account.v1` and so on. Default `tasselli.a11y`. */
  keyPrefix?: string;
}

export function sameAccessibilityOwner(left: AccessibilityOwner | undefined, right: AccessibilityOwner | undefined): boolean {
  return !!left && !!right && left.userId === right.userId && left.sessionId === right.sessionId;
}

/**
 * Chooses what to show when the account copy loads. The account wins unless the device holds different, non-empty
 * overrides and the person has not picked the account; then the device shows and `mismatch` asks the product to let
 * the person choose.
 */
export function resolveAccessibilityHydration(
  account: AccessibilityRecord,
  device?: DeviceAccessibilityRecord,
  accountChosen = false,
): AccessibilityHydration {
  if (accountChosen || !device || Object.keys(device.overrides).length === 0 || sameAccessibility(account.overrides, device.overrides)) {
    return { source: 'account', overrides: account.overrides, mismatch: false };
  }
  return { source: 'device', overrides: device.overrides, mismatch: true };
}

export function draftMatchesRecord(draft: AccountAccessibilityDraft, record: AccessibilityRecord): boolean {
  return draft.baseRevision === record.revision && canonicalAccessibility(draft.overrides) === canonicalAccessibility(record.overrides);
}

function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error('Expected object.');
  }
  const object = value as Record<string, unknown>;
  const present = Object.keys(object);
  if (present.length !== keys.length || present.some((key) => !keys.includes(key))) throw new Error('Unexpected fields.');
  return object;
}

function owner(value: unknown): AccessibilityOwner {
  const object = exact(value, ['userId', 'sessionId']);
  const { userId, sessionId } = object;
  if (typeof userId !== 'string' || !userId || typeof sessionId !== 'string' || !sessionId) throw new Error('Invalid owner.');
  return { userId, sessionId };
}

function accountCache(value: unknown): AccountAccessibilityCache {
  const object = exact(value, ['owner', 'record']);
  return { owner: owner(object.owner), record: accessibilityRecord(object.record) };
}

function accountDraft(value: unknown): AccountAccessibilityDraft {
  const object = exact(value, ['owner', 'baseRevision', 'overrides', 'mode', 'updatedAt']);
  const { baseRevision, mode, updatedAt } = object;
  if (!Number.isSafeInteger(baseRevision) || (baseRevision as number) < 0 || (mode !== 'session-only' && mode !== 'account') || !isInstant(updatedAt)) {
    throw new Error('Invalid draft.');
  }
  return { owner: owner(object.owner), baseRevision: baseRevision as number, overrides: accessibilityOverrides(object.overrides), mode, updatedAt };
}

function choice(value: unknown): { owner: AccessibilityOwner; enabled: boolean } {
  const object = exact(value, ['owner', 'enabled']);
  if (typeof object.enabled !== 'boolean') throw new Error('Invalid choice.');
  return { owner: owner(object.owner), enabled: object.enabled };
}

function ownerOnly(value: unknown): { owner: AccessibilityOwner } {
  return { owner: owner(exact(value, ['owner']).owner) };
}

export interface AccessibilityStorage {
  readonly keys: Readonly<{ device: string; account: string; draft: string; deviceCopy: string; accountSource: string }>;
  loadDevice(): DeviceAccessibilityRecord | undefined;
  /** Returns whether the value was stored; storage that is missing, blocked or full gives `false`. */
  saveDevice(overrides: AccessibilityOverrides, now?: Date): boolean;
  loadAccount(owner: AccessibilityOwner): AccessibilityRecord | undefined;
  saveAccount(owner: AccessibilityOwner, record: AccessibilityRecord): boolean;
  loadDraft(owner: AccessibilityOwner): AccountAccessibilityDraft | undefined;
  saveDraft(draft: AccountAccessibilityDraft): boolean;
  clearDraft(owner: AccessibilityOwner): void;
  /** Whether the person asked to keep the device copy next to the account. */
  loadDeviceCopyChoice(owner: AccessibilityOwner): boolean;
  saveDeviceCopyChoice(owner: AccessibilityOwner, enabled: boolean): boolean;
  /** Whether the person chose the account copy over a differing device copy. */
  loadAccountSourceChoice(owner: AccessibilityOwner): boolean;
  saveAccountSourceChoice(owner: AccessibilityOwner): boolean;
  /** On sign-out or identity change: every account-bound value goes; the device copy stays. */
  clearAccount(): void;
}

/**
 * The browser-side store of the accessibility preferences. Reads never throw: a missing, malformed or foreign value
 * reads as absent. Writes validate their input (an invalid value throws) and report a storage failure as `false`.
 * Rendering never depends on the store.
 */
export function createAccessibilityStorage(storage: AccessibilityStorageLike, options: AccessibilityStorageOptions = {}): AccessibilityStorage {
  const prefix = options.keyPrefix ?? 'tasselli.a11y';
  const keys = Object.freeze({
    device: `${prefix}.device.v1`,
    account: `${prefix}.account.v1`,
    draft: `${prefix}.draft.v1`,
    deviceCopy: `${prefix}.device-copy.v1`,
    accountSource: `${prefix}.account-source.v1`,
  });

  function read<T>(key: string, parse: (value: unknown) => T): T | undefined {
    try {
      const raw = storage.getItem(key);
      return raw === null ? undefined : parse(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }

  function write(key: string, value: unknown): boolean {
    const text = JSON.stringify(value);
    try {
      storage.setItem(key, text);
      return true;
    } catch {
      return false;
    }
  }

  function remove(key: string) {
    try {
      storage.removeItem(key);
    } catch {
      // Nothing to do: the value is only read back for its owner.
    }
  }

  function loadDraft(who: AccessibilityOwner) {
    const value = read(keys.draft, accountDraft);
    return value && sameAccessibilityOwner(value.owner, who) ? value : undefined;
  }

  return {
    keys,
    loadDevice: () => read(keys.device, deviceAccessibilityRecord),
    saveDevice: (overrides, now = new Date()) =>
      write(keys.device, deviceAccessibilityRecord({ schemaVersion: 1, overrides, updatedAt: now.toISOString() })),
    loadAccount(who) {
      const value = read(keys.account, accountCache);
      return value && sameAccessibilityOwner(value.owner, who) ? value.record : undefined;
    },
    saveAccount: (who, record) => write(keys.account, { owner: accountOwner(who), record: accessibilityRecord(record) }),
    loadDraft,
    saveDraft: (draft) => write(keys.draft, accountDraft(draft)),
    clearDraft(who) {
      if (loadDraft(who)) remove(keys.draft);
    },
    loadDeviceCopyChoice(who) {
      const value = read(keys.deviceCopy, choice);
      return !!value && sameAccessibilityOwner(value.owner, who) && value.enabled;
    },
    saveDeviceCopyChoice: (who, enabled) => write(keys.deviceCopy, { owner: accountOwner(who), enabled }),
    loadAccountSourceChoice(who) {
      const value = read(keys.accountSource, ownerOnly);
      return !!value && sameAccessibilityOwner(value.owner, who);
    },
    saveAccountSourceChoice: (who) => write(keys.accountSource, { owner: accountOwner(who) }),
    clearAccount() {
      remove(keys.account);
      remove(keys.draft);
      remove(keys.deviceCopy);
      remove(keys.accountSource);
    },
  };
}

function accountOwner(value: AccessibilityOwner): AccessibilityOwner {
  return owner(value);
}
