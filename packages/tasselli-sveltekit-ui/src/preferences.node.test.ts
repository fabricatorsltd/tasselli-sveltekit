import { AccessibilityController, AccountPreferencesError, createAccessibilityStorage, type AccessibilityOverrides, type AccessibilityRecord, type AccountPreferences } from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessibilityEditor, type PreferencesSnapshot } from './preferences.js';

const owner = { userId: '0f8fad5b-d9cb-469f-a165-70867728950e', sessionId: 's1' };
const record = (overrides: AccessibilityOverrides = {}, revision = 1): AccessibilityRecord => ({ schemaVersion: 1, overrides, revision, updatedAt: null });

function memory() {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), removeItem: (key: string) => void map.delete(key), map };
}

/** A store of one record that bumps its revision on every write, like the product's API would. */
function port(initial: AccessibilityRecord = record()) {
  let stored = initial;
  const writes: Array<{ expectedRevision: number; overrides: AccessibilityOverrides }> = [];
  const behavior: { read?: () => Promise<unknown>; write?: (update: { expectedRevision: number; overrides: AccessibilityOverrides }) => Promise<unknown> } = {};
  const api: AccountPreferences = {
    read: async () => (behavior.read ? ((await behavior.read()) as never) : { record: stored }),
    write: async (update) => {
      writes.push(update);
      if (behavior.write) return behavior.write(update);
      stored = record(update.overrides, stored.revision + 1);
      return stored;
    },
  };
  return { api, writes, behavior, set: (next: AccessibilityRecord) => (stored = next), get: () => stored };
}

function setup(options: { account?: ReturnType<typeof port>; signedIn?: boolean; initial?: AccessibilityOverrides; device?: AccessibilityOverrides; draft?: Parameters<ReturnType<typeof createAccessibilityStorage>['saveDraft']>[0] } = {}) {
  const store = memory();
  const storage = createAccessibilityStorage(store);
  if (options.device) storage.saveDevice(options.device);
  if (options.draft) storage.saveDraft(options.draft);
  const applied: AccessibilityOverrides[] = [];
  const snapshots: PreferencesSnapshot[] = [];
  const onUnauthenticated = vi.fn();
  const editor = new AccessibilityEditor({
    account: options.account?.api,
    owner: options.signedIn === false ? undefined : owner,
    applier: { update: (overrides) => applied.push(overrides) },
    storage,
    initial: options.initial,
    delay: 600,
    onChange: (snapshot) => snapshots.push(snapshot),
    onUnauthenticated,
  });
  return { editor, storage, applied, snapshots, store, onUnauthenticated, last: () => editor.snapshot };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('on the device', () => {
  it('shows the stored copy, applies edits live and keeps them on the device', async () => {
    const { editor, storage, applied } = setup({ signedIn: false, device: { textScale: 150 } });
    await editor.start();
    expect(editor.snapshot).toMatchObject({ mode: 'device', loaded: true, overrides: { textScale: 150 } });
    expect(applied.at(-1)).toEqual({ textScale: 150 });
    editor.edit({ textScale: 175, motion: 'reduced' });
    expect(applied.at(-1)).toEqual({ textScale: 175, motion: 'reduced' });
    expect(storage.loadDevice()?.overrides).toEqual({ textScale: 175, motion: 'reduced' });
    expect(editor.snapshot.pending).toBe(false);
  });

  it('shows what the server rendered when the device holds nothing', async () => {
    const { editor, applied } = setup({ signedIn: false, initial: { contrast: 'high' } });
    expect(editor.snapshot.overrides).toEqual({ contrast: 'high' });
    await editor.start();
    expect(applied.at(-1)).toEqual({ contrast: 'high' });
  });

  it('refuses an invalid change before applying anything', async () => {
    const { editor, applied } = setup({ signedIn: false });
    await editor.start();
    const before = applied.length;
    expect(() => editor.edit({ textScale: 999 } as never)).toThrow();
    expect(applied).toHaveLength(before);
  });

  it('says when the device could not keep the value', async () => {
    const store = memory();
    store.setItem = () => {
      throw new Error('full');
    };
    const editor = new AccessibilityEditor({ storage: createAccessibilityStorage(store), onChange: () => {} });
    await editor.start();
    editor.edit({ textScale: 150 });
    expect(editor.snapshot.deviceFailed).toBe(true);
  });
});

describe('with an account', () => {
  it('reads the record, shows it and saves an edit after the debounce, once', async () => {
    const account = port(record({ textScale: 125 }, 3));
    const { editor, storage } = setup({ account });
    await editor.start();
    expect(editor.snapshot).toMatchObject({ mode: 'account', overrides: { textScale: 125 }, pending: false, loaded: true });
    editor.edit({ textScale: 150 });
    editor.edit({ textScale: 175 });
    expect(editor.snapshot.pending).toBe(true);
    await vi.advanceTimersByTimeAsync(599);
    expect(account.writes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(account.writes).toEqual([{ expectedRevision: 3, overrides: { textScale: 175 } }]);
    expect(editor.snapshot).toMatchObject({ pending: false, record: { revision: 4 }, busy: false });
    expect(storage.loadDraft(owner)).toBeUndefined();
    expect(storage.loadAccount(owner)?.revision).toBe(4);
  });

  it('keeps a draft on the device until the account has the change', async () => {
    const account = port();
    const { editor, storage } = setup({ account });
    await editor.start();
    editor.edit({ motion: 'none' });
    expect(storage.loadDraft(owner)).toMatchObject({ baseRevision: 1, overrides: { motion: 'none' }, mode: 'account' });
  });

  it('saves again with the newest value when an edit arrives during a save', async () => {
    const account = port();
    let release: () => void = () => {};
    account.behavior.write = (update) =>
      new Promise((resolve) => {
        release = () => resolve(record(update.overrides, 2));
      });
    const { editor } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    expect(editor.snapshot.busy).toBe(true);
    editor.edit({ textScale: 200 });
    account.behavior.write = async (update) => record(update.overrides, 3);
    release();
    await vi.advanceTimersByTimeAsync(1500);
    expect(account.writes.map((write) => write.overrides)).toEqual([{ textScale: 150 }, { textScale: 200 }]);
    expect(editor.snapshot).toMatchObject({ pending: false, record: { revision: 3 }, overrides: { textScale: 200 } });
  });

  it('recovers from a conflict: the person chooses the newer settings', async () => {
    const account = port(record({}, 1));
    account.behavior.write = async () => {
      account.set(record({ lineSpacing: 'wide' }, 2));
      throw new AccountPreferencesError('conflict');
    };
    const { editor, applied } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    expect(editor.snapshot.conflict?.overrides).toEqual({ lineSpacing: 'wide' });
    expect(editor.snapshot).toMatchObject({ pending: true, overrides: { textScale: 150 } });
    editor.useConflict();
    expect(editor.snapshot).toMatchObject({ conflict: undefined, pending: false, overrides: { lineSpacing: 'wide' }, record: { revision: 2 } });
    expect(applied.at(-1)).toEqual({ lineSpacing: 'wide' });
  });

  it('recovers from a conflict: the person keeps their changes and they are saved over the newer record', async () => {
    const account = port(record({}, 1));
    let conflicts = 1;
    account.behavior.write = async (update) => {
      if (conflicts-- > 0) {
        account.set(record({ lineSpacing: 'wide' }, 2));
        throw new AccountPreferencesError('conflict');
      }
      account.set(record(update.overrides, 3));
      return account.get();
    };
    const { editor } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    editor.keepConflict();
    await vi.advanceTimersByTimeAsync(700);
    expect(account.writes.at(-1)).toEqual({ expectedRevision: 2, overrides: { textScale: 150 } });
    expect(editor.snapshot).toMatchObject({ conflict: undefined, pending: false, record: { revision: 3 } });
  });

  it('treats a conflict that already holds the change as saved', async () => {
    const account = port(record({}, 1));
    account.behavior.write = async () => {
      account.set(record({ textScale: 150 }, 2));
      throw new AccountPreferencesError('conflict');
    };
    const { editor } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    expect(editor.snapshot).toMatchObject({ pending: false, conflict: undefined, record: { revision: 2 } });
  });

  it('keeps the change pending when the account is out of reach, and saves on request', async () => {
    const account = port();
    account.behavior.write = async () => {
      throw new Error('503');
    };
    const { editor } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    expect(editor.snapshot).toMatchObject({ available: false, pending: true, overrides: { textScale: 150 } });
    account.behavior.write = undefined;
    await editor.saveNow();
    expect(editor.snapshot).toMatchObject({ available: true, pending: false, record: { revision: 2 } });
  });

  it('passes a retry-after hint on', async () => {
    vi.setSystemTime(1_000_000);
    const account = port();
    account.behavior.write = async () => {
      throw new AccountPreferencesError('unavailable', { retryAfterSeconds: 30 });
    };
    const { editor } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    expect(editor.snapshot.retryAt).toBe(1_000_000 + 600 + 30_000);
  });

  it('starts from the cache and the draft when the account cannot be read, and reads again on request', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const first = setup({ account, draft: undefined });
    await first.editor.start();
    first.editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(700);
    // A later visit: the account is down, the cache and the draft of the same owner still show.
    account.behavior.read = async () => {
      throw new Error('down');
    };
    const store = first.store;
    const storage = createAccessibilityStorage(store);
    storage.saveDraft({ owner, baseRevision: 3, overrides: { textScale: 200 }, mode: 'account', updatedAt: new Date().toISOString() });
    const snapshots: PreferencesSnapshot[] = [];
    const editor = new AccessibilityEditor({ account: account.api, owner, storage, onChange: (snapshot) => snapshots.push(snapshot) });
    await editor.start();
    expect(editor.snapshot).toMatchObject({ available: false, pending: true, mode: 'account', overrides: { textScale: 200 }, record: { revision: 3 } });
    account.behavior.read = undefined;
    account.set(record({ textScale: 150 }, 3));
    await editor.saveNow();
    expect(editor.snapshot).toMatchObject({ available: true, overrides: { textScale: 200 } });
  });

  it('forgets everything account-bound when the account says the session ended', async () => {
    const account = port();
    const { editor, storage, onUnauthenticated } = setup({ account });
    await editor.start();
    storage.saveDevice({ motion: 'reduced' });
    editor.edit({ textScale: 150 });
    account.behavior.write = async () => {
      throw new AccountPreferencesError('unauthenticated');
    };
    await vi.advanceTimersByTimeAsync(700);
    expect(editor.snapshot).toMatchObject({ mode: 'device', record: undefined, pending: false });
    expect(storage.loadAccount(owner)).toBeUndefined();
    expect(storage.loadDraft(owner)).toBeUndefined();
    expect(storage.loadDevice()?.overrides).toEqual({ motion: 'reduced' });
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('answers an unauthenticated first read the same way', async () => {
    const account = port();
    account.behavior.read = async () => {
      throw new AccountPreferencesError('unauthenticated');
    };
    const { editor, onUnauthenticated } = setup({ account });
    await editor.start();
    expect(editor.snapshot.mode).toBe('device');
    expect(onUnauthenticated).toHaveBeenCalled();
  });

  it('saves a draft left by an earlier visit', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { editor } = setup({ account, draft: { owner, baseRevision: 2, overrides: { textScale: 175 }, mode: 'account', updatedAt: new Date().toISOString() } });
    await editor.start();
    expect(editor.snapshot).toMatchObject({ overrides: { textScale: 175 }, pending: true });
    await vi.advanceTimersByTimeAsync(700);
    expect(account.writes).toEqual([{ expectedRevision: 2, overrides: { textScale: 175 } }]);
  });

  it('reports a draft made on an older revision as a conflict instead of overwriting', async () => {
    const account = port(record({ lineSpacing: 'wide' }, 5));
    const { editor } = setup({ account, draft: { owner, baseRevision: 2, overrides: { textScale: 175 }, mode: 'account', updatedAt: new Date().toISOString() } });
    await editor.start();
    expect(editor.snapshot.conflict?.revision).toBe(5);
    expect(account.writes).toEqual([]);
  });

  it('never reads a draft of another owner', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { editor } = setup({ account, draft: { owner: { userId: 'other', sessionId: 's9' }, baseRevision: 2, overrides: { textScale: 200 }, mode: 'account', updatedAt: new Date().toISOString() } });
    await editor.start();
    expect(editor.snapshot.overrides).toEqual({ textScale: 125 });
  });
});

describe('when the device and the account disagree', () => {
  const differing = () => setup({ account: port(record({ textScale: 125 }, 2)), device: { textScale: 200 } });

  it('shows the device copy and asks the person to choose', async () => {
    const { editor, account } = { ...differing(), account: undefined };
    await editor.start();
    expect(editor.snapshot).toMatchObject({ mode: 'mismatch', overrides: { textScale: 200 } });
    expect(account).toBeUndefined();
  });

  it('uses the account when chosen, and remembers the choice', async () => {
    const { editor, storage } = differing();
    await editor.start();
    editor.useAccount();
    expect(editor.snapshot).toMatchObject({ mode: 'account', overrides: { textScale: 125 } });
    expect(storage.loadAccountSourceChoice(owner)).toBe(true);
  });

  it('saves the device settings to the account when chosen', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { editor } = setup({ account, device: { textScale: 200 } });
    await editor.start();
    editor.useDeviceForAccount();
    await vi.advanceTimersByTimeAsync(700);
    expect(account.writes).toEqual([{ expectedRevision: 2, overrides: { textScale: 200 } }]);
  });

  it('applies for this session only without saving, and can save after all', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { editor } = setup({ account, device: { textScale: 200 } });
    await editor.start();
    editor.sessionOnly();
    editor.edit({ textScale: 175 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(account.writes).toEqual([]);
    expect(editor.snapshot).toMatchObject({ mode: 'session-only', overrides: { textScale: 175 } });
    editor.saveToAccount();
    await vi.advanceTimersByTimeAsync(700);
    expect(account.writes).toEqual([{ expectedRevision: 2, overrides: { textScale: 175 } }]);
    expect(editor.snapshot.mode).toBe('account');
  });
});

describe('the rest', () => {
  it('copies the shown settings to the device', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { editor, storage } = setup({ account });
    await editor.start();
    expect(editor.copyToDevice()).toBe(true);
    expect(storage.loadDevice()?.overrides).toEqual({ textScale: 125 });
  });

  it('stops answering after it is disposed, and a late save never reaches anything', async () => {
    const account = port();
    const { editor, snapshots } = setup({ account });
    await editor.start();
    editor.edit({ textScale: 150 });
    editor.dispose();
    const count = snapshots.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(account.writes).toEqual([]);
    expect(snapshots).toHaveLength(count);
  });

  it('uses the controller it is given', async () => {
    const controller = new AccessibilityController({ delay: 5 });
    const account = port();
    const editor = new AccessibilityEditor({ account: account.api, owner, controller, onChange: () => {} });
    await editor.start();
    editor.edit({ textScale: 150 });
    await vi.advanceTimersByTimeAsync(10);
    expect(account.writes).toHaveLength(1);
  });
});
