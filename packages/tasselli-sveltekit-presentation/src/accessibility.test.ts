import { assert, test } from 'vitest';
import {
  AccessibilityController,
  AccessibilityPreferenceError,
  AccountPreferencesError,
  accessibilityDefaults,
  accessibilityDraftState,
  accessibilityEditPlan,
  accessibilityOverrides,
  accessibilityPreferenceKeys,
  accessibilityPresets,
  accessibilityRecord,
  accessibilityRetryPlan,
  activeAccessibilityPresets,
  applyAccessibilityPreset,
  canonicalAccessibility,
  createAccessibilityStorage,
  deviceAccessibilityRecord,
  draftMatchesRecord,
  effectiveAccessibility,
  readAccountPreferences,
  recoveredAccessibilityState,
  removeAccessibilityPreset,
  resolveAccessibilityHydration,
  sameAccessibility,
  updateAccessibility,
  writeAccountPreferences,
  type AccessibilityOwner,
  type AccessibilityRecord,
  type AccessibilityStorageLike,
  type AccountPreferences,
} from './accessibility.ts';

function thrown(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return assert.fail('expected a throw');
}

const record = (overrides: object = {}, revision = 1): AccessibilityRecord => ({ schemaVersion: 1, overrides, revision, updatedAt: '2026-11-01T10:00:00Z' });

test('overrides are validated: unknown keys, wrong values and non-plain objects throw without echoing the value', () => {
  assert.deepEqual(accessibilityOverrides({ textScale: 150, motion: 'reduced', underlineLinks: true }), { textScale: 150, motion: 'reduced', underlineLinks: true });
  for (const bad of [{ textScale: 130 }, { motion: 'fast' }, { underlineLinks: 'yes' }, { unknown: 1 }, { fontFamily: 'company' }, null, [], 'x', Object.create(null)]) {
    assert.instanceOf(thrown(() => accessibilityOverrides(bad)), AccessibilityPreferenceError, JSON.stringify(bad));
  }
  const error = thrown(() => accessibilityOverrides({ motion: 'secret-value' })) as Error;
  assert.notInclude(error.message, 'secret-value');
  const polluted = JSON.parse('{"__proto__": {"textScale": 150}}');
  assert.instanceOf(thrown(() => accessibilityOverrides(polluted)), AccessibilityPreferenceError, 'a prototype key is not a preference');
});

test('every preference has a default, and the effective value is the default with the overrides on top', () => {
  assert.deepEqual([...accessibilityPreferenceKeys].sort(), Object.keys(accessibilityDefaults).sort());
  assert.deepEqual(effectiveAccessibility({}), accessibilityDefaults);
  assert.strictEqual(effectiveAccessibility({ textScale: 200 }).textScale, 200);
  assert.strictEqual(effectiveAccessibility({ textScale: 200 }).lineSpacing, 'default');
  assert.isTrue(Object.isFrozen(accessibilityDefaults));
});

test('records have an exact shape and a valid revision and instant', () => {
  assert.deepEqual(accessibilityRecord(record({ motion: 'none' })), record({ motion: 'none' }));
  assert.deepEqual(accessibilityRecord({ ...record(), updatedAt: null }).updatedAt, null);
  for (const bad of [{ ...record(), revision: -1 }, { ...record(), revision: 1.5 }, { ...record(), schemaVersion: 2 }, { ...record(), updatedAt: '2026-11-01' }, { ...record(), extra: 1 }, { schemaVersion: 1, overrides: {}, revision: 1 }]) {
    assert.instanceOf(thrown(() => accessibilityRecord(bad)), AccessibilityPreferenceError);
  }
  assert.deepEqual(deviceAccessibilityRecord({ schemaVersion: 1, overrides: {}, updatedAt: '2026-11-01T10:00:00+01:00' }).overrides, {});
  assert.instanceOf(thrown(() => deviceAccessibilityRecord({ schemaVersion: 1, overrides: {}, updatedAt: null })), AccessibilityPreferenceError);
});

test('equal overrides compare equal whatever their key order', () => {
  assert.isTrue(sameAccessibility({ motion: 'none', textScale: 125 }, { textScale: 125, motion: 'none' }));
  assert.isFalse(sameAccessibility({ motion: 'none' }, {}));
  assert.strictEqual(canonicalAccessibility({ motion: 'none', textScale: 125 }), '{"textScale":125,"motion":"none"}');
});

test('updateAccessibility sets or clears one preference and never mutates', () => {
  const current = { textScale: 150 } as const;
  assert.deepEqual(updateAccessibility(current, 'motion', 'none'), { textScale: 150, motion: 'none' });
  assert.deepEqual(updateAccessibility(current, 'textScale', undefined), {});
  assert.deepEqual(current, { textScale: 150 });
  assert.instanceOf(thrown(() => updateAccessibility(current, 'textScale', 130 as never)), AccessibilityPreferenceError);
});

test('presets apply, show as active and remove only their own values', () => {
  const both = applyAccessibilityPreset(applyAccessibilityPreset({}, 'focus'), 'reduced-motion');
  assert.deepEqual(activeAccessibilityPresets(both).sort(), ['focus', 'reduced-motion']);
  assert.strictEqual(both.motion, 'reduced');
  const withoutFocus = removeAccessibilityPreset(both, 'focus');
  assert.strictEqual(withoutFocus.motion, 'reduced', 'reduced-motion still needs it');
  assert.isUndefined(withoutFocus.readingGuide);
  assert.deepEqual(removeAccessibilityPreset({ textScale: 150, lineSpacing: 'wide', underlineLinks: true }, 'larger-text'), { underlineLinks: true });
  assert.instanceOf(thrown(() => applyAccessibilityPreset({}, 'nope' as never)), AccessibilityPreferenceError);
  for (const preset of Object.values(accessibilityPresets)) accessibilityOverrides(preset.overrides);
});

function memoryStorage(failWrites = false) {
  const values = new Map<string, string>();
  const storage: AccessibilityStorageLike = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      if (failWrites) throw new Error('quota');
      values.set(key, value);
    },
    removeItem: (key) => void values.delete(key),
  };
  return { storage, values };
}

const alice: AccessibilityOwner = { userId: '0f8fad5b-d9cb-469f-a165-70867728950e', sessionId: 's1' };
const bob: AccessibilityOwner = { userId: '5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', sessionId: 's2' };

test('the device copy round-trips and a corrupt value reads as absent', () => {
  const { storage, values } = memoryStorage();
  const store = createAccessibilityStorage(storage);
  assert.isUndefined(store.loadDevice());
  assert.isTrue(store.saveDevice({ textScale: 150 }, new Date('2026-11-01T10:00:00Z')));
  assert.deepEqual(store.loadDevice(), { schemaVersion: 1, overrides: { textScale: 150 }, updatedAt: '2026-11-01T10:00:00.000Z' });
  assert.isTrue(values.has('tasselli.a11y.device.v1'));
  values.set('tasselli.a11y.device.v1', '{not json');
  assert.isUndefined(store.loadDevice());
  values.set('tasselli.a11y.device.v1', JSON.stringify({ schemaVersion: 1, overrides: { fontFamily: 'company' }, updatedAt: '2026-11-01T10:00:00Z' }));
  assert.isUndefined(store.loadDevice(), 'a value the schema no longer allows is dropped');
  assert.instanceOf(thrown(() => store.saveDevice({ textScale: 130 } as never)), AccessibilityPreferenceError);
});

test('storage that fails to write reports false and storage that fails to read reads as absent', () => {
  const store = createAccessibilityStorage(memoryStorage(true).storage);
  assert.isFalse(store.saveDevice({}));
  const broken = createAccessibilityStorage({ getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } });
  assert.isUndefined(broken.loadDevice());
  assert.isFalse(broken.loadDeviceCopyChoice(alice));
  broken.clearAccount();
});

test('account values are read back only for the owner that wrote them, and sign-out clears them but keeps the device copy', () => {
  const { storage, values } = memoryStorage();
  const store = createAccessibilityStorage(storage, { keyPrefix: 'shop.a11y' });
  store.saveDevice({ motion: 'none' });
  store.saveAccount(alice, record({ textScale: 150 }));
  store.saveDraft({ owner: alice, baseRevision: 1, overrides: { motion: 'none' }, mode: 'account', updatedAt: '2026-11-01T10:00:00Z' });
  store.saveDeviceCopyChoice(alice, true);
  store.saveAccountSourceChoice(alice);
  assert.deepEqual([...values.keys()].sort(), ['shop.a11y.account.v1', 'shop.a11y.device-copy.v1', 'shop.a11y.account-source.v1', 'shop.a11y.device.v1', 'shop.a11y.draft.v1'].sort());
  assert.deepEqual(store.loadAccount(alice)?.overrides, { textScale: 150 });
  assert.isUndefined(store.loadAccount(bob));
  assert.isUndefined(store.loadAccount({ userId: '0f8fad5b-d9cb-469f-a165-70867728950e', sessionId: 'other' }), 'a new session is a new owner');
  assert.isUndefined(store.loadDraft(bob));
  assert.isTrue(store.loadDeviceCopyChoice(alice));
  assert.isFalse(store.loadDeviceCopyChoice(bob));
  assert.isTrue(store.loadAccountSourceChoice(alice));
  assert.isFalse(store.loadAccountSourceChoice(bob));
  store.clearDraft(bob);
  assert.isDefined(store.loadDraft(alice), "another owner's clear leaves it");
  store.clearDraft(alice);
  assert.isUndefined(store.loadDraft(alice));
  store.saveDraft({ owner: alice, baseRevision: 1, overrides: {}, mode: 'session-only', updatedAt: '2026-11-01T10:00:00Z' });
  store.clearAccount();
  assert.deepEqual([...values.keys()], ['shop.a11y.device.v1']);
});

test('hydration shows the account unless a different, non-empty device copy exists and the account was not chosen', () => {
  const account = record({ textScale: 150 });
  const device = (overrides: object) => ({ schemaVersion: 1 as const, overrides, updatedAt: '2026-11-01T10:00:00Z' });
  assert.deepEqual(resolveAccessibilityHydration(account), { source: 'account', overrides: account.overrides, mismatch: false });
  assert.strictEqual(resolveAccessibilityHydration(account, device({})).source, 'account');
  assert.strictEqual(resolveAccessibilityHydration(account, device({ textScale: 150 })).source, 'account');
  assert.deepEqual(resolveAccessibilityHydration(account, device({ motion: 'none' })), { source: 'device', overrides: { motion: 'none' }, mismatch: true });
  assert.strictEqual(resolveAccessibilityHydration(account, device({ motion: 'none' }), true).source, 'account');
  assert.isTrue(draftMatchesRecord({ owner: alice, baseRevision: 1, overrides: { textScale: 150 }, mode: 'account', updatedAt: '2026-11-01T10:00:00Z' }, account));
  assert.isFalse(draftMatchesRecord({ owner: alice, baseRevision: 0, overrides: { textScale: 150 }, mode: 'account', updatedAt: '2026-11-01T10:00:00Z' }, account));
});

function port(overrides: Partial<AccountPreferences> = {}): AccountPreferences & { writes: unknown[] } {
  const writes: unknown[] = [];
  return {
    writes,
    read: async () => ({ record: record({ textScale: 150 }, 3) }),
    write: async (update) => {
      writes.push(update);
      return record(update.overrides, update.expectedRevision + 1);
    },
    ...overrides,
  };
}

test('an account read is validated and failures map to a status', async () => {
  assert.deepEqual(await readAccountPreferences(port()), { status: 'ready', record: record({ textScale: 150 }, 3) });
  const pending = await readAccountPreferences(port({ read: async () => ({ record: record({}, 3), pending: { expectedRevision: 3, overrides: { motion: 'none' } } }) }));
  assert.deepEqual(pending, { status: 'ready', record: record({}, 3), pending: { expectedRevision: 3, overrides: { motion: 'none' } } });
  assert.deepEqual(await readAccountPreferences(port({ read: async () => ({ record: { schemaVersion: 1, overrides: { x: 1 }, revision: 1, updatedAt: null } }) })), { status: 'unavailable' }, 'a malformed record is never trusted');
  assert.deepEqual(await readAccountPreferences(port({ read: async () => ({ record: record(), pending: { expectedRevision: -1, overrides: {} } }) })), { status: 'unavailable' });
  assert.deepEqual(await readAccountPreferences(port({ read: async () => { throw new AccountPreferencesError('unauthenticated'); } })), { status: 'unauthenticated' });
  assert.deepEqual(await readAccountPreferences(port({ read: async () => { throw new TypeError('boom'); } })), { status: 'unavailable' });
  assert.deepEqual(await readAccountPreferences(port({ read: async () => { throw new AccountPreferencesError('conflict'); } })), { status: 'unavailable' });
  const limited = await readAccountPreferences(port({ read: async () => { throw new AccountPreferencesError('unavailable', { retryAfterSeconds: 30 }); } }), () => 1000);
  assert.deepEqual(limited, { status: 'unavailable', retryAt: 31000 });
  const capped = await readAccountPreferences(port({ read: async () => { throw new AccountPreferencesError('unavailable', { retryAfterSeconds: 99999 }); } }), () => 0);
  assert.deepEqual(capped, { status: 'unavailable', retryAt: 300000 }, 'a retry hint is capped at five minutes');
});

test('a write is sent on the revision it was made on and accepted only when the answer moved past it with the same overrides', async () => {
  const base = record({ textScale: 150 }, 3);
  const fake = port();
  const saved = await writeAccountPreferences(fake, base, { textScale: 150, motion: 'none' });
  assert.deepEqual(saved, { status: 'saved', record: record({ textScale: 150, motion: 'none' }, 4) });
  assert.deepEqual(fake.writes, [{ expectedRevision: 3, overrides: { textScale: 150, motion: 'none' } }]);

  const unchanged = port();
  assert.deepEqual(await writeAccountPreferences(unchanged, base, { textScale: 150 }), { status: 'saved', record: base });
  assert.deepEqual(unchanged.writes, [], 'nothing to send');

  const sameRevision = port({ write: async (update) => record(update.overrides, update.expectedRevision) });
  assert.deepEqual(await writeAccountPreferences(sameRevision, base, { motion: 'none' }), { status: 'unavailable' }, 'a backend that ignored the write');
  const altered = port({ write: async (update) => record({ ...update.overrides, textScale: 200 }, update.expectedRevision + 1) });
  assert.deepEqual(await writeAccountPreferences(altered, base, { motion: 'none' }), { status: 'unavailable' }, 'a backend that changed the value');
  const garbage = port({ write: async () => ({ nope: true }) });
  assert.deepEqual(await writeAccountPreferences(garbage, base, { motion: 'none' }), { status: 'unavailable' });

  assert.deepEqual(await writeAccountPreferences(port({ write: async () => { throw new AccountPreferencesError('conflict'); } }), base, { motion: 'none' }), { status: 'conflict' });
  assert.deepEqual(await writeAccountPreferences(port({ write: async () => { throw new AccountPreferencesError('unauthenticated'); } }), base, { motion: 'none' }), { status: 'unauthenticated' });
  assert.deepEqual(await writeAccountPreferences(port(), base, { motion: 'fast' } as never), { status: 'unavailable' }, 'invalid overrides never reach the port');
});

test('draft, edit and retry plans', () => {
  const stored = record({ textScale: 150 }, 3);
  const draft = (baseRevision: number, overrides: object) => ({ owner: alice, baseRevision, overrides, mode: 'account' as const, updatedAt: '2026-11-01T10:00:00Z' });
  assert.deepEqual(accessibilityDraftState(undefined, stored, true), { pending: true, conflict: false });
  assert.deepEqual(accessibilityDraftState(draft(3, { textScale: 150 }), stored), { pending: false, conflict: false });
  assert.deepEqual(accessibilityDraftState(draft(3, { motion: 'none' }), stored), { pending: true, conflict: false });
  assert.deepEqual(accessibilityDraftState(draft(2, { motion: 'none' }), stored), { pending: true, conflict: true });
  assert.deepEqual(accessibilityEditPlan({ motion: 'none' }, stored, true), { pending: true, resave: true, schedule: false, acknowledged: false });
  assert.deepEqual(accessibilityEditPlan({ motion: 'none' }, stored, false), { pending: true, resave: false, schedule: true, acknowledged: false });
  assert.deepEqual(accessibilityEditPlan({ textScale: 150 }, stored, false), { pending: false, resave: false, schedule: false, acknowledged: true });
  assert.strictEqual(accessibilityRetryPlan(stored, undefined, {}, true), 'recover');
  assert.strictEqual(accessibilityRetryPlan(stored, undefined, { textScale: 150 }, false), 'acknowledged');
  assert.strictEqual(accessibilityRetryPlan(stored, draft(2, { motion: 'none' }), { motion: 'none' }, false), 'conflict');
  assert.strictEqual(accessibilityRetryPlan(stored, undefined, { motion: 'none' }, false, 2), 'conflict');
  assert.strictEqual(accessibilityRetryPlan(stored, draft(3, { motion: 'none' }), { motion: 'none' }, false), 'retry');
  assert.deepEqual(recoveredAccessibilityState(stored, { textScale: 150 }), { hasNewer: false, overrides: { textScale: 150 } });
  assert.isTrue(recoveredAccessibilityState(stored, { motion: 'none' }).hasNewer);
});

function manualTimers() {
  let next = 1;
  const pending = new Map<number, () => void>();
  return {
    timers: {
      setTimeout: (callback: () => void) => {
        pending.set(next, callback);
        return next++;
      },
      clearTimeout: (handle: unknown) => void pending.delete(handle as number),
    },
    pending,
    fire: () => {
      for (const [handle, callback] of [...pending]) {
        pending.delete(handle);
        callback();
      }
    },
  };
}

test('the controller debounces saves, runs one at a time and only in account mode', async () => {
  const clock = manualTimers();
  const controller = new AccessibilityController({ timers: clock.timers });
  const calls: string[] = [];
  assert.isFalse(controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => calls.push('early')), 'not bound yet');
  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'device');
  assert.isFalse(controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => calls.push('device')), 'device mode does not save to the account');
  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'account');
  assert.isTrue(controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => calls.push('first')));
  assert.isTrue(controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => calls.push('second')));
  assert.strictEqual(clock.pending.size, 1, 'a newer edit replaces the schedule');
  clock.fire();
  assert.deepEqual(calls, ['second']);
  assert.isFalse(controller.schedule('5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', () => calls.push('other person')));

  let release!: () => void;
  const running = controller.execute('0f8fad5b-d9cb-469f-a165-70867728950e', () => new Promise<string>((resolve) => (release = () => resolve('done'))));
  assert.deepEqual(await controller.execute('0f8fad5b-d9cb-469f-a165-70867728950e', async () => 'again'), { accepted: false }, 'one save at a time');
  release();
  assert.deepEqual(await running, { accepted: true, value: 'done' });
  assert.deepEqual(await controller.execute('0f8fad5b-d9cb-469f-a165-70867728950e', async () => 'next'), { accepted: true, value: 'next' });
  assert.deepEqual(await controller.execute('5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', async () => 'foreign'), { accepted: false });
});

test('a save in flight is stale after a person or mode change, and its failure is swallowed', async () => {
  const controller = new AccessibilityController({ timers: manualTimers().timers });
  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'account');
  let release!: () => void;
  const running = controller.execute('0f8fad5b-d9cb-469f-a165-70867728950e', () => new Promise<string>((resolve) => (release = () => resolve('late'))));
  controller.bind('5d1c9a3e-7b2f-4e60-8a41-2c3d4e5f6a7b', 'account');
  release();
  assert.deepEqual(await running, { accepted: false }, 'the answer never reaches the next person');

  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'account');
  const failing = controller.execute('0f8fad5b-d9cb-469f-a165-70867728950e', async () => {
    throw new Error('network');
  });
  controller.setMode('device');
  assert.deepEqual(await failing, { accepted: false });

  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'account');
  let rejected: unknown;
  await controller.execute('0f8fad5b-d9cb-469f-a165-70867728950e', async () => {
    throw new Error('current failure');
  }).catch((error) => (rejected = error));
  assert.strictEqual((rejected as Error).message, 'current failure', 'a current failure reaches the caller');
});

test('the controller maps an account read to what to do and ends everything on sign-out', () => {
  const clock = manualTimers();
  const controller = new AccessibilityController({ timers: clock.timers });
  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'account');
  assert.strictEqual(controller.accessStatus('ready'), 'ready');
  assert.strictEqual(controller.accessStatus('unavailable'), 'preserve');
  controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => assert.fail('must not run'));
  assert.strictEqual(controller.accessStatus('unauthenticated'), 'clear');
  clock.fire();
  assert.isFalse(controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => undefined), 'signed out means unbound');
  controller.bind('0f8fad5b-d9cb-469f-a165-70867728950e', 'account');
  controller.schedule('0f8fad5b-d9cb-469f-a165-70867728950e', () => assert.fail('must not run'));
  controller.dispose();
  clock.fire();
});
