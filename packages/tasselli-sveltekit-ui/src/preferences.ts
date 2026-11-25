// The state machine behind `<AccessibilityPanel>`: where an edit goes (the device, the account, this session only), the
// debounced and serialized save to the account, the conflict a save can meet, and the live application of the result.
// It is built from the pieces of `@fabricatorsltd/tasselli-sveltekit-presentation/accessibility` and holds no DOM of its own, so a
// product can drive its own screen with it. Plain TypeScript; the browser pieces (storage, applier) are passed in.
import {
  AccessibilityController,
  accessibilityDraftState,
  accessibilityEditPlan,
  accessibilityOverrides,
  accessibilityRetryPlan,
  draftMatchesRecord,
  readAccountPreferences,
  resolveAccessibilityHydration,
  sameAccessibility,
  writeAccountPreferences,
  type AccessibilityMode,
  type AccessibilityOverrides,
  type AccessibilityOwner,
  type AccessibilityRecord,
  type AccessibilityStorage,
  type AccountPreferences,
} from '@fabricatorsltd/tasselli-sveltekit-presentation/accessibility';

/** What the editor needs of the applier: `AccessibilityApplier` satisfies it. */
export interface PreferencesApplier {
  update(overrides: AccessibilityOverrides): void;
}

export interface PreferencesSnapshot {
  /** The preferences shown and in effect. */
  readonly overrides: AccessibilityOverrides;
  /** Where an edit goes. */
  readonly mode: AccessibilityMode;
  /** The account's record, once read or saved. */
  readonly record: AccessibilityRecord | undefined;
  /** A newer record the account holds, found when a save met a conflict. The person chooses. */
  readonly conflict: AccessibilityRecord | undefined;
  /** A change is not saved to the account yet. */
  readonly pending: boolean;
  /** False while the account is out of reach (the changes are kept on the device meanwhile). */
  readonly available: boolean;
  /** A read or a save is running. */
  readonly busy: boolean;
  /** The first read has finished. */
  readonly loaded: boolean;
  /** The device could not keep a value (storage blocked or full). */
  readonly deviceFailed: boolean;
  /** When the account asked to be tried again (epoch milliseconds). */
  readonly retryAt: number | undefined;
}

export interface PreferencesEditorOptions {
  /** The product's account store. Without it, and without an `owner`, preferences stay on the device. */
  account?: AccountPreferences | undefined;
  /** The signed-in person. Account values are kept and read back for this owner only. */
  owner?: AccessibilityOwner | undefined;
  applier?: PreferencesApplier | undefined;
  storage?: AccessibilityStorage | undefined;
  /** The preferences the server rendered: what shows until the account or the device answers. */
  initial?: AccessibilityOverrides | undefined;
  /** Debounce of an account save in milliseconds. Default 600. */
  delay?: number;
  /** Replace the controller, for tests. */
  controller?: AccessibilityController;
  /** Called with every new snapshot. */
  onChange: (snapshot: PreferencesSnapshot) => void;
  /** Called when the account says the session ended; the product signs the person out of its own state. */
  onUnauthenticated?: () => void;
  now?: () => Date;
}

type Mutable = { -readonly [K in keyof PreferencesSnapshot]: PreferencesSnapshot[K] };

export class AccessibilityEditor {
  readonly #options: PreferencesEditorOptions;
  readonly #controller: AccessibilityController;
  #state: Mutable;
  #resave = false;
  #disposed = false;

  constructor(options: PreferencesEditorOptions) {
    this.#options = options;
    this.#controller = options.controller ?? new AccessibilityController({ delay: options.delay ?? 600 });
    this.#state = {
      overrides: accessibilityOverrides(options.initial ?? {}),
      mode: 'device',
      record: undefined,
      conflict: undefined,
      pending: false,
      available: true,
      busy: false,
      loaded: false,
      deviceFailed: false,
      retryAt: undefined,
    };
  }

  get snapshot(): PreferencesSnapshot {
    return Object.freeze({ ...this.#state });
  }

  get #account(): { port: AccountPreferences; owner: AccessibilityOwner } | undefined {
    const { account, owner } = this.#options;
    return account && owner ? { port: account, owner } : undefined;
  }

  #set(patch: Partial<Mutable>) {
    if (this.#disposed) return;
    Object.assign(this.#state, patch);
    this.#options.onChange(this.snapshot);
  }

  #show(overrides: AccessibilityOverrides) {
    this.#options.applier?.update(overrides);
    this.#set({ overrides });
  }

  /** Reads what the device and the account hold and applies the result. Call once; `reload` reads the account again. */
  async start(): Promise<void> {
    const account = this.#account;
    const device = this.#options.storage?.loadDevice();
    if (!account) {
      this.#controller.bind(undefined, 'device');
      this.#show(device?.overrides ?? this.#state.overrides);
      this.#set({ mode: 'device', loaded: true });
      return;
    }
    this.#controller.bind(account.owner.userId, 'account');
    this.#set({ busy: true });
    const screen = await readAccountPreferences(account.port);
    if (this.#disposed) return;
    const storage = this.#options.storage;
    if (screen.status === 'unauthenticated') return this.#signedOut();
    if (screen.status === 'unavailable') {
      // The account is out of reach: what the person had stays, from the cache of this owner and its draft.
      const cached = storage?.loadAccount(account.owner);
      const draft = storage?.loadDraft(account.owner);
      this.#show(draft?.overrides ?? cached?.overrides ?? device?.overrides ?? this.#state.overrides);
      this.#set({ mode: draft?.mode === 'session-only' ? 'session-only' : 'account', record: cached, available: false, pending: true, busy: false, loaded: true, retryAt: screen.retryAt });
      this.#controller.setMode(this.#state.mode);
      return;
    }
    const { record } = screen;
    storage?.saveAccount(account.owner, record);
    const hydration = resolveAccessibilityHydration(record, device, storage?.loadAccountSourceChoice(account.owner) ?? false);
    let overrides = hydration.overrides;
    let mode: AccessibilityMode = hydration.mismatch ? 'mismatch' : 'account';
    let pending = false;
    let conflict: AccessibilityRecord | undefined;
    const draft = storage?.loadDraft(account.owner);
    if (!hydration.mismatch && draft && !draftMatchesRecord(draft, record)) {
      const found = accessibilityDraftState(draft, record, screen.pending !== undefined);
      overrides = draft.overrides;
      if (draft.mode === 'session-only') mode = 'session-only';
      else if (found.conflict) conflict = record;
      else pending = true;
    } else if (!hydration.mismatch && screen.pending) {
      // The product's server accepted a write it did not acknowledge: show it, and save it again (a write equal to the record is not sent).
      overrides = screen.pending.overrides;
      pending = true;
    }
    this.#controller.setMode(mode);
    this.#show(overrides);
    this.#set({ mode, record, conflict, pending: pending || conflict !== undefined, available: true, busy: false, loaded: true, retryAt: undefined });
    if (pending && mode === 'account') this.#schedule();
  }

  /** Applies a change: live, then to the device or to the account after the debounce. */
  edit(next: AccessibilityOverrides): void {
    const overrides = accessibilityOverrides(next);
    this.#show(overrides);
    const { mode, record, busy } = this.#state;
    const account = this.#account;
    const storage = this.#options.storage;
    if (!account || mode === 'device' || mode === 'mismatch') {
      this.#set({ deviceFailed: storage ? !storage.saveDevice(overrides, this.#options.now?.()) : false });
      return;
    }
    const kept = storage?.saveDraft({ owner: account.owner, baseRevision: record?.revision ?? 0, overrides, mode: mode === 'session-only' ? 'session-only' : 'account', updatedAt: (this.#options.now?.() ?? new Date()).toISOString() });
    this.#set({ deviceFailed: storage ? kept === false : false });
    if (mode === 'session-only') return;
    const plan = accessibilityEditPlan(overrides, record, busy);
    if (plan.acknowledged) {
      storage?.clearDraft(account.owner);
      this.#set({ pending: false, conflict: undefined });
      return;
    }
    this.#set({ pending: true });
    if (plan.resave) this.#resave = true;
    else if (plan.schedule) this.#schedule();
  }

  #schedule() {
    const account = this.#account;
    if (account) this.#controller.schedule(account.owner.userId, () => void this.#save());
  }

  /** Saves now (the retry button): reads the record first when the account was out of reach. */
  async saveNow(): Promise<void> {
    if (!this.#account || this.#state.busy) return;
    if (!this.#state.record || !this.#state.available) {
      const keep = this.#state.overrides;
      await this.start();
      if (this.#disposed || this.#state.mode !== 'account') return;
      if (!sameAccessibility(keep, this.#state.overrides)) this.edit(keep);
    }
    await this.#save();
  }

  async #save(): Promise<void> {
    const account = this.#account;
    const record = this.#state.record;
    if (!account || !record || this.#state.mode !== 'account') return;
    const overrides = this.#state.overrides;
    this.#set({ busy: true });
    let run;
    try {
      run = await this.#controller.execute(account.owner.userId, () => writeAccountPreferences(account.port, record, overrides, this.#options.now ? () => this.#options.now!().getTime() : undefined));
    } catch {
      // `execute` rethrows only what the write itself threw, and writeAccountPreferences does not throw.
      this.#set({ busy: false, available: false });
      return;
    }
    if (this.#disposed) return;
    if (!run.accepted) {
      this.#set({ busy: false });
      return;
    }
    const result = run.value;
    const storage = this.#options.storage;
    if (result.status === 'saved') {
      storage?.saveAccount(account.owner, result.record);
      const current = this.#state.overrides;
      const same = sameAccessibility(current, result.record.overrides);
      if (same) storage?.clearDraft(account.owner);
      this.#set({ record: result.record, pending: !same, available: true, busy: false, retryAt: undefined, conflict: undefined });
      if (!same || this.#resave) {
        this.#resave = false;
        this.#schedule();
      }
      return;
    }
    if (result.status === 'unauthenticated') return this.#signedOut();
    if (result.status === 'unavailable') {
      this.#set({ busy: false, available: false, pending: true, retryAt: result.retryAt });
      return;
    }
    // A conflict: the account moved on. Read it, then decide from the draft and what the person has now.
    const latest = await readAccountPreferences(account.port);
    if (this.#disposed) return;
    if (latest.status !== 'ready') {
      this.#set({ busy: false, available: false, pending: true });
      if (latest.status === 'unauthenticated') this.#signedOut();
      return;
    }
    const plan = accessibilityRetryPlan(latest.record, storage?.loadDraft(account.owner), this.#state.overrides, latest.pending !== undefined, record.revision);
    storage?.saveAccount(account.owner, latest.record);
    if (plan === 'acknowledged') {
      storage?.clearDraft(account.owner);
      this.#set({ record: latest.record, pending: false, busy: false, available: true, conflict: undefined });
    } else if (plan === 'conflict') {
      this.#set({ record: latest.record, conflict: latest.record, pending: true, busy: false, available: true });
    } else {
      // Nothing of the person's was lost: save again on the record just read.
      this.#set({ record: latest.record, busy: false, available: true });
      this.#schedule();
    }
  }

  #signedOut() {
    this.#controller.accessStatus('unauthenticated');
    this.#options.storage?.clearAccount();
    const device = this.#options.storage?.loadDevice();
    this.#show(device?.overrides ?? this.#state.overrides);
    this.#set({ mode: 'device', record: undefined, conflict: undefined, pending: false, available: true, busy: false, loaded: true });
    this.#options.onUnauthenticated?.();
  }

  /** Mismatch: show and keep the account's settings. */
  useAccount(): void {
    const account = this.#account;
    const record = this.#state.record;
    if (!account || !record || this.#state.mode !== 'mismatch') return;
    this.#options.storage?.saveAccountSourceChoice(account.owner);
    this.#controller.setMode('account');
    this.#show(record.overrides);
    this.#set({ mode: 'account', pending: false });
  }

  /** Mismatch: keep the device's settings and save them to the account. */
  useDeviceForAccount(): void {
    if (this.#state.mode !== 'mismatch' || !this.#account) return;
    this.#options.storage?.saveAccountSourceChoice(this.#account.owner);
    this.#controller.setMode('account');
    const overrides = this.#state.overrides;
    this.#set({ mode: 'account' });
    this.edit(overrides);
  }

  /** Mismatch: apply the device's settings for this session without saving them anywhere. */
  sessionOnly(): void {
    if (this.#state.mode !== 'mismatch') return;
    this.#controller.setMode('session-only');
    this.#set({ mode: 'session-only' });
  }

  /** Session only: save what is shown to the account after all. */
  saveToAccount(): void {
    if (this.#state.mode !== 'session-only' || !this.#account) return;
    this.#controller.setMode('account');
    const overrides = this.#state.overrides;
    this.#set({ mode: 'account' });
    this.edit(overrides);
  }

  /** Conflict: take the account's newer settings. */
  useConflict(): void {
    const account = this.#account;
    const conflict = this.#state.conflict;
    if (!account || !conflict) return;
    this.#options.storage?.clearDraft(account.owner);
    this.#show(conflict.overrides);
    this.#set({ record: conflict, conflict: undefined, pending: false });
  }

  /** Conflict: keep the person's changes and save them over the newer record. */
  keepConflict(): void {
    const conflict = this.#state.conflict;
    if (!conflict) return;
    this.#set({ record: conflict, conflict: undefined, pending: true });
    this.#schedule();
  }

  /** Keeps the shown settings on this device too (for a page, such as the sign-in, that has no account to read). */
  copyToDevice(): boolean {
    const kept = this.#options.storage?.saveDevice(this.#state.overrides, this.#options.now?.()) ?? false;
    this.#set({ deviceFailed: !kept });
    return kept;
  }

  dispose(): void {
    this.#disposed = true;
    this.#controller.dispose();
  }
}
