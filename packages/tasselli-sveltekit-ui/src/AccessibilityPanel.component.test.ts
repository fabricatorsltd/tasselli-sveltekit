import { render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { AccountPreferencesError, createAccessibilityStorage, type AccessibilityOverrides, type AccessibilityRecord, type AccountPreferences } from '@tasselli/sveltekit-presentation/accessibility';
import { describe, expect, it, vi } from 'vitest';
import AccessibilityPanel from './AccessibilityPanel.svelte';
import type { AccessibilityPanelProps } from './accessibility-props.js';

const owner = { userId: '0f8fad5b-d9cb-469f-a165-70867728950e', sessionId: 's1' };
const record = (overrides: AccessibilityOverrides = {}, revision = 1): AccessibilityRecord => ({ schemaVersion: 1, overrides, revision, updatedAt: null });

function memory() {
  const map = new Map<string, string>();
  return { getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => void map.set(key, value), removeItem: (key: string) => void map.delete(key) };
}

function port(initial = record()) {
  let stored = initial;
  const writes: AccessibilityOverrides[] = [];
  const behavior: { write?: (overrides: AccessibilityOverrides) => Promise<unknown> } = {};
  const api: AccountPreferences = {
    read: async () => ({ record: stored }),
    write: async ({ overrides }) => {
      writes.push(overrides);
      if (behavior.write) return behavior.write(overrides);
      stored = record(overrides, stored.revision + 1);
      return stored;
    },
  };
  return { api, writes, behavior, set: (next: AccessibilityRecord) => (stored = next) };
}

function mount(props: Partial<AccessibilityPanelProps> = {}) {
  const applied: AccessibilityOverrides[] = [];
  const storage = createAccessibilityStorage(memory());
  const onChange = vi.fn();
  const result = render(AccessibilityPanel, { props: { applier: { update: (overrides) => applied.push(overrides) }, storage, onChange, delay: 10, ...props } });
  return { ...result, applied, storage, onChange, user: userEvent.setup() };
}

const status = () => document.querySelector('.kit-a11y__status-text')!.textContent;
const group = (name: string) => screen.getByRole('group', { name });
const radio = (legend: string, label: string) => within(group(legend)).getByRole('radio', { name: label }) as HTMLInputElement;

describe('AccessibilityPanel: on the device', () => {
  it('shows every group with named controls and the defaults checked', async () => {
    mount();
    for (const name of ['Presets', 'Text', 'Highlights', 'Colors', 'Motion and reading', 'Keyboard']) expect(screen.getByRole('region', { name })).toBeTruthy();
    expect(radio('Text size', '100%').checked).toBe(true);
    expect(radio('Line spacing', 'Normal').checked).toBe(true);
    expect(radio('Color scheme', 'System').checked).toBe(true);
    expect(radio('Reading guide', 'None').checked).toBe(true);
    expect((screen.getByRole('switch', { name: /Single-key shortcuts/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('switch', { name: /Underline links/ }) as HTMLInputElement).checked).toBe(false);
    await waitFor(() => expect(status()).toBe('Saved on this device.'));
  });

  it('shows what the server rendered until the stores answer', () => {
    mount({ initial: { textScale: 150 } });
    expect(radio('Text size', '150%').checked).toBe(true);
  });

  it('keeps the radio names of two panels apart', () => {
    mount();
    mount();
    const names = new Set([...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].map((input) => input.name));
    const perPanel = new Set([...document.querySelectorAll('.kit-a11y')[0]!.querySelectorAll<HTMLInputElement>('input[type=radio]')].map((input) => input.name));
    expect(names.size).toBe(perPanel.size * 2);
  });

  it('applies a choice live, keeps it on the device and reports it', async () => {
    const { user, applied, storage, onChange } = mount();
    await user.click(radio('Text size', '150%'));
    expect(applied.at(-1)).toEqual({ textScale: 150 });
    expect(storage.loadDevice()?.overrides).toEqual({ textScale: 150 });
    expect(onChange).toHaveBeenLastCalledWith({ textScale: 150 });
    expect(radio('Text size', '150%').checked).toBe(true);
    await user.click(radio('Text size', '100%'));
    expect(applied.at(-1)).toEqual({});
    expect(storage.loadDevice()?.overrides).toEqual({});
  });

  it('applies a switch', async () => {
    const { user, applied } = mount();
    await user.click(screen.getByRole('switch', { name: /Underline links/ }));
    expect(applied.at(-1)).toEqual({ underlineLinks: true });
    await user.click(screen.getByRole('switch', { name: /Single-key shortcuts/ }));
    expect(applied.at(-1)).toEqual({ underlineLinks: true, singleKeyShortcuts: false });
  });

  it('applies the stored device copy when it mounts', async () => {
    const storage = createAccessibilityStorage(memory());
    storage.saveDevice({ motion: 'reduced' });
    const { applied } = mount({ storage });
    await waitFor(() => expect(radio('Animations', 'Reduced').checked).toBe(true));
    expect(applied.at(-1)).toEqual({ motion: 'reduced' });
  });

  it('applies a preset, says so, and takes it back with Undo', async () => {
    const { user, applied } = mount();
    const larger = screen.getByRole('checkbox', { name: /Larger text/ }) as HTMLInputElement;
    await user.click(larger);
    expect(applied.at(-1)).toEqual({ textScale: 150, lineSpacing: 'wide' });
    expect(larger.checked).toBe(true);
    expect(status()).toBe('Preset applied.');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(applied.at(-1)).toEqual({});
    expect(status()).toBe('Change undone.');
    expect(larger.checked).toBe(false);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('removes a preset but keeps a value another active preset needs', async () => {
    const { user, applied } = mount();
    await user.click(screen.getByRole('checkbox', { name: /Focus/ }));
    // Focus brings reduced motion with it, so that preset is in effect too.
    expect((screen.getByRole('checkbox', { name: /Reduced motion/ }) as HTMLInputElement).checked).toBe(true);
    expect(radio('Animations', 'Reduced').checked).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: /Reduced motion/ }));
    // Focus still needs reduced motion: the value stays, and so does the check.
    expect((screen.getByRole('checkbox', { name: /Reduced motion/ }) as HTMLInputElement).checked).toBe(true);
    expect(applied.at(-1)).toMatchObject({ motion: 'reduced', readingGuide: 'line' });
    expect(status()).toBe('Preset removed. Values another preset needs were kept.');
  });

  it('resets to the defaults, announces it and can undo the reset', async () => {
    const { user, applied } = mount({ initial: { textScale: 175 } });
    await waitFor(() => expect(radio('Text size', '175%').checked).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(applied.at(-1)).toEqual({});
    expect(status()).toBe('Settings reset to the defaults.');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(applied.at(-1)).toEqual({ textScale: 175 });
    expect(radio('Text size', '175%').checked).toBe(true);
  });

  it('says when the device cannot keep the settings', async () => {
    const store = memory();
    store.setItem = () => {
      throw new Error('full');
    };
    const { user } = mount({ storage: createAccessibilityStorage(store) });
    await user.click(radio('Text size', '150%'));
    await waitFor(() => expect(status()).toBe('This device could not keep your settings.'));
  });

  it('takes the heading level and keeps its status region mounted', () => {
    mount({ headingLevel: 3 });
    expect(screen.getByRole('heading', { name: 'Text' }).tagName).toBe('H3');
    expect(document.querySelector('[role="status"]')).not.toBeNull();
  });
});

describe('AccessibilityPanel: with an account', () => {
  it('shows the account settings and saves a change after the wait', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { user, applied, storage } = mount({ account: account.api, owner });
    await waitFor(() => expect(radio('Text size', '125%').checked).toBe(true));
    expect(status()).toBe('Saved to your account.');
    // The account answers when the test says so, or on a slow machine it can answer before the status is read.
    let answer = () => {};
    account.behavior.write = (overrides) => new Promise((resolve) => (answer = () => resolve(record(overrides, 3))));
    await user.click(radio('Text size', '175%'));
    expect(status()).toBe('Not saved to your account yet.');
    expect(applied.at(-1)).toEqual({ textScale: 175 });
    await waitFor(() => expect(account.writes).toEqual([{ textScale: 175 }]));
    answer();
    await waitFor(() => expect(status()).toBe('Saved to your account.'));
    expect(storage.loadAccount(owner)?.revision).toBe(3);
  });

  it('asks which settings to use when the device and the account differ', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const storage = createAccessibilityStorage(memory());
    storage.saveDevice({ textScale: 200 });
    const { user, applied } = mount({ account: account.api, owner, storage });
    const choose = await screen.findByRole('group', { name: 'Which settings do you want?' });
    expect(status()).toBe('This device and your account have different settings.');
    expect(radio('Text size', '200%').checked).toBe(true);
    await user.click(within(choose).getByRole('button', { name: 'Use my account settings' }));
    expect(applied.at(-1)).toEqual({ textScale: 125 });
    expect(screen.queryByRole('group', { name: 'Which settings do you want?' })).toBeNull();
    expect(radio('Text size', '125%').checked).toBe(true);
  });

  it('applies for this session only and offers to save after all', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const storage = createAccessibilityStorage(memory());
    storage.saveDevice({ textScale: 200 });
    const { user } = mount({ account: account.api, owner, storage });
    await user.click(await screen.findByRole('button', { name: 'This session only' }));
    await waitFor(() => expect(status()).toBe('Applied for this session only.'));
    await user.click(radio('Text size', '150%'));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(account.writes).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Save to my account' }));
    await waitFor(() => expect(account.writes).toEqual([{ textScale: 150 }]));
  });

  it('offers the newer settings or the person own after a conflict', async () => {
    const account = port(record({}, 1));
    account.behavior.write = async () => {
      account.set(record({ lineSpacing: 'wide' }, 2));
      throw new AccountPreferencesError('conflict');
    };
    const { user, applied } = mount({ account: account.api, owner });
    await waitFor(() => expect(status()).toBe('Saved to your account.'));
    await user.click(radio('Text size', '150%'));
    const choose = await screen.findByRole('group', { name: 'Your account settings were changed somewhere else.' });
    expect(status()).toBe('Your account settings were changed somewhere else.');
    await user.click(within(choose).getByRole('button', { name: 'Use the newer settings' }));
    expect(applied.at(-1)).toEqual({ lineSpacing: 'wide' });
    expect(screen.queryByRole('group', { name: /changed somewhere else/ })).toBeNull();
  });

  it('keeps the change when the account is out of reach and tries again on request', async () => {
    const account = port(record({}, 1));
    account.behavior.write = async () => {
      throw new Error('503');
    };
    const { user } = mount({ account: account.api, owner });
    await waitFor(() => expect(status()).toBe('Saved to your account.'));
    await user.click(radio('Text size', '150%'));
    await waitFor(() => expect(status()).toBe('Your account is out of reach. Your settings are kept on this device until it is back.'));
    account.behavior.write = undefined;
    await user.click(screen.getByRole('button', { name: 'Try again now' }));
    await waitFor(() => expect(status()).toBe('Saved to your account.'));
    expect(account.writes.at(-1)).toEqual({ textScale: 150 });
  });

  it('tells the product when the account says the session ended', async () => {
    const account = port(record({}, 1));
    account.behavior.write = async () => {
      throw new AccountPreferencesError('unauthenticated');
    };
    const onUnauthenticated = vi.fn();
    const { user } = mount({ account: account.api, owner, onUnauthenticated });
    await waitFor(() => expect(status()).toBe('Saved to your account.'));
    await user.click(radio('Text size', '150%'));
    await waitFor(() => expect(onUnauthenticated).toHaveBeenCalledTimes(1));
    expect(status()).toBe('Saved on this device.');
  });

  it('copies the settings to the device for pages that cannot read the account', async () => {
    const account = port(record({ textScale: 125 }, 2));
    const { user, storage } = mount({ account: account.api, owner });
    await waitFor(() => expect(radio('Text size', '125%').checked).toBe(true));
    await user.click(screen.getByRole('button', { name: 'Copy to this device' }));
    expect(storage.loadDevice()?.overrides).toEqual({ textScale: 125 });
    expect(status()).toBe('Copied to this device.');
  });

  it('shows no account controls to someone who is signed out', () => {
    mount();
    expect(screen.queryByRole('button', { name: 'Copy to this device' })).toBeNull();
  });
});
