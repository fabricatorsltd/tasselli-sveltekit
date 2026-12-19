import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ariaKeys, createShortcuts, defaultOpenKeys, describeKeys, isCharacterShortcut, parseKeys, sequenceGapMs, type Shortcut, type ShortcutDocument } from './shortcuts.js';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-20T10:00:00Z'));
});
afterEach(() => vi.useRealTimers());

interface Press {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  code?: string;
  target?: unknown;
  altGraph?: boolean;
}

function press(init: Press) {
  const event = { ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, isComposing: false, keyCode: 0, code: '', target: null, defaultPrevented: false, ...init, getModifierState: (name: string) => name === 'AltGraph' && init.altGraph === true, preventDefault() { event.defaultPrevented = true; } };
  return event as unknown as KeyboardEvent & { defaultPrevented: boolean };
}

const field = (localName: string, extra: Record<string, unknown> = {}) => ({ localName, getAttribute: () => null, ...extra }) as unknown as Element;

function fakeDocument(dialogs: Array<{ palette?: boolean; modal?: boolean }> = [], active: Element | null = null) {
  const listeners = new Set<(event: KeyboardEvent) => void>();
  const document = {
    activeElement: active,
    addEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => void listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: KeyboardEvent) => void) => void listeners.delete(listener),
    querySelectorAll: () =>
      dialogs.map((dialog) => ({
        classList: { contains: (name: string) => dialog.palette === true && name === 'kit-palette' },
        matches: () => dialog.modal !== false,
        getAttribute: () => 'true',
      })),
    fire: (event: KeyboardEvent) => listeners.forEach((listener) => listener(event)),
    count: () => listeners.size,
  };
  return document as unknown as ShortcutDocument & { activeElement: Element | null; fire(event: KeyboardEvent): void; count(): number };
}

function setup(bindings: Shortcut[], options: Partial<Parameters<typeof createShortcuts>[0]> = {}) {
  const document = fakeDocument();
  const shortcuts = createShortcuts({ bindings, document, mac: false, ...options });
  return { shortcuts, document };
}

const open = () => {
  const run = vi.fn();
  return { run, binding: { id: 'palette.open', keys: defaultOpenKeys, run } satisfies Shortcut };
};

describe('keys', () => {
  it('reads modifiers, keys and sequences', () => {
    expect(parseKeys('Mod+K', false)).toMatchObject([{ ctrl: true, meta: false, key: 'k', character: false }]);
    expect(parseKeys('Mod+K', true)).toMatchObject([{ ctrl: false, meta: true, key: 'k' }]);
    expect(parseKeys('g e', false)).toMatchObject([{ key: 'g', character: true }, { key: 'e', character: true }]);
    expect(parseKeys('Ctrl+Shift+P Plus Space Escape', false).map((step) => step.key)).toEqual(['p', '+', ' ', 'Escape']);
    expect(parseKeys('?', false)[0]).toMatchObject({ key: '?', character: true });
    for (const bad of ['', ' g', 'g ', 'g  e', 'Mod+', 'Hyper+K', 'Ctrl+kk', 'Ctrl+k+', 3 as never]) expect(() => parseKeys(bad), String(bad)).toThrow(TypeError);
  });

  it('tells a character shortcut from a modified one', () => {
    for (const keys of ['g', '?', 'g e', 'Shift+K', 'Ctrl+K g']) expect(isCharacterShortcut(keys), keys).toBe(true);
    for (const keys of ['Mod+K', 'Ctrl+Shift+P', 'Alt+ArrowDown', 'Escape', 'F1', 'Ctrl+K Ctrl+B']) expect(isCharacterShortcut(keys), keys).toBe(false);
  });

  it('describes the keys for the platform, with the word between the steps of a sequence', () => {
    expect(describeKeys('Mod+K', { mac: false })).toEqual([{ type: 'key', text: 'Ctrl' }, { type: 'key', text: 'K' }]);
    expect(describeKeys('Mod+K', { mac: true })).toEqual([{ type: 'key', text: '\u2318' }, { type: 'key', text: 'K' }]);
    expect(describeKeys('g e', { mac: false })).toEqual([{ type: 'key', text: 'G' }, { type: 'then' }, { type: 'key', text: 'E' }]);
    expect(describeKeys('Alt+ArrowDown', { mac: false }).map((part) => (part.type === 'key' ? part.text : '|'))).toEqual(['Alt', '\u2193']);
  });

  it('names a one-step shortcut for aria-keyshortcuts and leaves a sequence out', () => {
    expect(ariaKeys('Mod+K', { mac: false })).toBe('Control+K');
    expect(ariaKeys('Mod+K', { mac: true })).toBe('Meta+K');
    expect(ariaKeys('Ctrl+Shift+P', { mac: false })).toBe('Control+Shift+P');
    expect(ariaKeys('Escape', { mac: false })).toBe('Escape');
    expect(ariaKeys('g e', { mac: false })).toBeUndefined();
  });
});

describe('createShortcuts', () => {
  it('opens on Ctrl+K, and on Cmd+K on macOS only', () => {
    const { run, binding } = open();
    const { shortcuts } = setup([binding]);
    const event = press({ key: 'k', ctrlKey: true });
    expect(shortcuts.handle(event)).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(shortcuts.handle(press({ key: 'k', metaKey: true }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'k' }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, altKey: true }))).toBe(false);
    const mac = setup([open().binding], { mac: true });
    expect(mac.shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(false);
    expect(mac.shortcuts.handle(press({ key: 'k', metaKey: true }))).toBe(true);
  });

  it('works from a text field, an input and a contenteditable alike', () => {
    for (const target of [field('input'), field('textarea'), field('select'), field('div', { isContentEditable: true })]) {
      const { run, binding } = open();
      const { shortcuts } = setup([binding]);
      expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, target })), String((target as Element).localName)).toBe(true);
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it('matches a letter by its physical key when Option changes the character', () => {
    const { run, binding } = open();
    const mac = setup([{ ...binding, keys: 'Alt+K' }], { mac: true });
    expect(mac.shortcuts.handle(press({ key: '\u02da', altKey: true, code: 'KeyK' }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('leaves the character AltGr types to the person, even for a Ctrl+Alt binding of that physical key', () => {
    const run = vi.fn();
    const { shortcuts } = setup([{ id: 'a', keys: 'Ctrl+Alt+E', run }]);
    // AltGr+E on a European layout: the euro sign, reported with Ctrl and Alt held.
    const euro = press({ key: '\u20ac', ctrlKey: true, altKey: true, code: 'KeyE', altGraph: true });
    expect(shortcuts.handle(euro)).toBe(false);
    expect(euro.defaultPrevented).toBe(false);
    expect(shortcuts.handle(press({ key: 'e', ctrlKey: true, altKey: true, code: 'KeyE' }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('never fires a binding with an unmodified step from a text field, whatever the character switch says', () => {
    for (const keys of ['Enter', 'Space', 'Backspace', 'ArrowDown', 'Shift+ArrowDown', 'Escape', 'F2', 'Ctrl+K Enter']) {
      const run = vi.fn();
      const { shortcuts } = setup([{ id: 'a', keys, run }], { characterShortcuts: true });
      const steps = keys.split(' ');
      const last = steps.at(-1)!.replace('Shift+', '');
      const key = last === 'Space' ? ' ' : last;
      for (const target of [field('input'), field('textarea'), field('div', { isContentEditable: true })]) {
        if (steps.length > 1) shortcuts.handle(press({ key: 'k', ctrlKey: true, target }));
        const event = press({ key, shiftKey: keys.includes('Shift+'), target });
        expect(shortcuts.handle(event), `${keys} in ${(target as Element).localName}`).toBe(false);
        expect(event.defaultPrevented).toBe(false);
        shortcuts.reset();
      }
      if (steps.length > 1) shortcuts.handle(press({ key: 'k', ctrlKey: true }));
      expect(shortcuts.handle(press({ key, shiftKey: keys.includes('Shift+') })), `${keys} outside a field`).toBe(true);
      expect(run).toHaveBeenCalledOnce();
    }
  });

  it('keeps a character shortcut off until the product turns it on', () => {
    const run = vi.fn();
    const bindings = [{ id: 'help', keys: '?', run }];
    const off = setup(bindings);
    expect(off.shortcuts.handle(press({ key: '?', shiftKey: true }))).toBe(false);
    const on = setup(bindings, { characterShortcuts: true });
    expect(on.shortcuts.handle(press({ key: '?', shiftKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    let switchedOn = false;
    const live = setup(bindings, { characterShortcuts: () => switchedOn });
    expect(live.shortcuts.handle(press({ key: '?' }))).toBe(false);
    switchedOn = true;
    expect(live.shortcuts.handle(press({ key: '?' }))).toBe(true);
  });

  it('never fires a character shortcut or a sequence while the person types', () => {
    for (const target of [field('input'), field('textarea'), field('select'), field('div', { isContentEditable: true }), field('div', { getAttribute: () => 'plaintext-only' })]) {
      const single = vi.fn();
      const sequence = vi.fn();
      const { shortcuts } = setup([{ id: 'one', keys: 'g', run: single }, { id: 'two', keys: 'h e', run: sequence }], { characterShortcuts: true });
      expect(shortcuts.handle(press({ key: 'g', target }))).toBe(false);
      expect(shortcuts.handle(press({ key: 'h', target }))).toBe(false);
      expect(shortcuts.handle(press({ key: 'e', target }))).toBe(false);
      expect([single, sequence].map((fn) => fn.mock.calls.length)).toEqual([0, 0]);
    }
    // Focus in a field counts even when the event names another target.
    const run = vi.fn();
    const document = fakeDocument([], field('input'));
    const { shortcuts } = (() => ({ shortcuts: createShortcuts({ bindings: [{ id: 'one', keys: 'g', run }], document, mac: false, characterShortcuts: true }) }))();
    expect(shortcuts.handle(press({ key: 'g' }))).toBe(false);
    document.activeElement = null;
    expect(shortcuts.handle(press({ key: 'g' }))).toBe(true);
  });

  it('runs a sequence within a second and starts over after a longer pause or another key', () => {
    const run = vi.fn();
    const { shortcuts } = setup([{ id: 'go.events', keys: 'g e', run }], { characterShortcuts: true });
    expect(shortcuts.handle(press({ key: 'g' }))).toBe(true);
    vi.advanceTimersByTime(sequenceGapMs);
    expect(shortcuts.handle(press({ key: 'e' }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();

    expect(shortcuts.handle(press({ key: 'g' }))).toBe(true);
    vi.advanceTimersByTime(sequenceGapMs + 1);
    expect(shortcuts.handle(press({ key: 'e' }))).toBe(false);
    expect(run).toHaveBeenCalledOnce();

    expect(shortcuts.handle(press({ key: 'g' }))).toBe(true);
    expect(shortcuts.handle(press({ key: 'x' }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'e' }))).toBe(false);
    // A wrong second key that starts a sequence of its own starts it.
    expect(shortcuts.handle(press({ key: 'g' }))).toBe(true);
    expect(shortcuts.handle(press({ key: 'g' }))).toBe(true);
    expect(shortcuts.handle(press({ key: 'e' }))).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('is off for sequences by default, and a sequence in progress ends when focus enters a field', () => {
    const run = vi.fn();
    const off = setup([{ id: 'a', keys: 'g e', run }]);
    expect(off.shortcuts.handle(press({ key: 'g' }))).toBe(false);
    expect(off.shortcuts.handle(press({ key: 'e' }))).toBe(false);
    const on = setup([{ id: 'a', keys: 'g e', run }], { characterShortcuts: true });
    expect(on.shortcuts.handle(press({ key: 'g' }))).toBe(true);
    expect(on.shortcuts.handle(press({ key: 'e', target: field('input') }))).toBe(false);
    expect(on.shortcuts.handle(press({ key: 'e' }))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs a sequence of modified keys from a field, since it is not a character shortcut', () => {
    const run = vi.fn();
    const { shortcuts } = setup([{ id: 'a', keys: 'Ctrl+K Ctrl+B', run }]);
    const target = field('input');
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, target }))).toBe(true);
    expect(shortcuts.handle(press({ key: 'b', ctrlKey: true, target }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('fires nothing during IME composition', () => {
    const { run, binding } = open();
    const { shortcuts } = setup([binding, { id: 'g', keys: 'g', run: vi.fn() }], { characterShortcuts: true });
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, isComposing: true }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, keyCode: 229 }))).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('fires nothing while a modal dialog other than the palette is open, and while the palette is open it does', () => {
    const { run, binding } = open();
    const dialogs: Array<{ palette?: boolean; modal?: boolean }> = [{ modal: true }];
    const document = fakeDocument(dialogs);
    const shortcuts = createShortcuts({ bindings: [binding], document, mac: false });
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(false);
    dialogs.splice(0, dialogs.length, { palette: true });
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(true);
    dialogs.splice(0, dialogs.length, { modal: false });
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('can be turned off, and leaves an event another handler already took', () => {
    const { run, binding } = open();
    let on = false;
    const { shortcuts } = setup([binding], { enabled: () => on });
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(false);
    on = true;
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true, ...{ defaultPrevented: true } }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(setup([binding], { enabled: false }).shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(false);
  });

  it('lets a binding keep the default of its key', () => {
    const { shortcuts } = setup([{ id: 'a', keys: 'Mod+K', run: vi.fn(), preventDefault: false }]);
    const event = press({ key: 'k', ctrlKey: true });
    expect(shortcuts.handle(event)).toBe(true);
    expect(event.defaultPrevented).toBe(false);
  });

  it('can be remapped: another keys string is another binding', () => {
    const { run, binding } = open();
    const { shortcuts } = setup([{ ...binding, keys: 'Ctrl+Shift+P' }]);
    expect(shortcuts.handle(press({ key: 'k', ctrlKey: true }))).toBe(false);
    expect(shortcuts.handle(press({ key: 'P', ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });

  it('attaches to the document and detaches', () => {
    const { run, binding } = open();
    const { shortcuts, document } = setup([binding]);
    const detach = shortcuts.attach();
    expect(document.count()).toBe(1);
    document.fire(press({ key: 'k', ctrlKey: true }));
    expect(run).toHaveBeenCalledOnce();
    detach();
    expect(document.count()).toBe(0);
  });

  it('refuses unreadable bindings, a repeated id, equal keys and a binding that starts another', () => {
    const run = vi.fn();
    const make = (...bindings: Shortcut[]) => () => createShortcuts({ bindings, document: fakeDocument(), mac: false });
    expect(make({ id: 'a', keys: 'Hyper+K', run })).toThrow(TypeError);
    expect(make({ id: 'a', keys: 'g', run }, { id: 'a', keys: 'h', run })).toThrow(/twice/);
    expect(make({ id: 'a', keys: 'g', run }, { id: 'b', keys: 'g', run })).toThrow(TypeError);
    expect(make({ id: 'a', keys: 'g', run }, { id: 'b', keys: 'g e', run })).toThrow(TypeError);
    expect(make({ id: 'a', keys: 'g e', run }, { id: 'b', keys: 'g h', run })).not.toThrow();
    expect(make({ id: 'a', keys: 'Mod+K', run: 1 as never })).toThrow(TypeError);
    expect(() => createShortcuts({} as never)).toThrow(TypeError);
  });
});
