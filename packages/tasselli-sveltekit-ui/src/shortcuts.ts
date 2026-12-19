// Keyboard shortcuts for a product: Ctrl+K (Cmd+K on macOS) to open the command palette, and sequences such as "g e".
// Single-character keys and sequences of printable keys without a modifier are character key shortcuts (WCAG 2.1.4):
// they are off until the product turns them on, never fire while the person is typing and can be remapped. A modified
// shortcut (Ctrl+K) works from a text field too; one with a step that has no Ctrl, Alt or Meta (Enter, Space, an arrow)
// does not, since the field needs the key. Nothing fires during IME composition, nor while a modal dialog other than the
// palette is open. The module carries no strings and no state of the page: the product stores the switch of
// the character shortcuts and passes it in.

/** `Mod+K`: Ctrl+K, or Cmd+K on macOS. The default opening binding. */
export const defaultOpenKeys = 'Mod+K';

/** The longest pause between two keys of a sequence, in milliseconds. */
export const sequenceGapMs = 1_000;

/** The class of the palette's dialog: the one modal dialog that does not stop the shortcuts. */
export const paletteDialogClass = 'kit-palette';

export interface Shortcut {
  /** Names the binding for `describeKeys` and the product's own bookkeeping. Unique. */
  id: string;
  /**
   * The keys: steps separated by one space (`g e` is a sequence), each step optional modifiers and one key joined by
   * `+`: `Mod+K`, `Ctrl+Shift+P`, `Alt+ArrowDown`, `?`, `g`, `Escape`. Modifiers are `Mod` (Cmd on macOS, else Ctrl),
   * `Ctrl`, `Alt`, `Shift` and `Meta`. A key is one character or a name of `KeyboardEvent.key` (`Enter`, `ArrowDown`, `F1`).
   * The `+` key itself is written `Plus`, and the space bar `Space`.
   */
  keys: string;
  run: (event: KeyboardEvent) => void;
  /** Call `preventDefault()` on the event that completed the binding. Default true. */
  preventDefault?: boolean;
}

/** The part of `document` the module uses. */
export interface ShortcutDocument {
  addEventListener(type: 'keydown', listener: (event: KeyboardEvent) => void): void;
  removeEventListener(type: 'keydown', listener: (event: KeyboardEvent) => void): void;
  querySelectorAll(selector: string): ArrayLike<Element>;
  readonly activeElement: Element | null;
}

export interface ShortcutsOptions {
  bindings: readonly Shortcut[];
  /** Turns every shortcut off while it answers false, for example while the product shows a screen of its own. Default on. */
  enabled?: boolean | (() => boolean);
  /**
   * The person's switch for character key shortcuts (single characters and sequences of printable keys without a
   * modifier). Default false: they never fire. The product must give the person a way to turn them off, and stores it.
   */
  characterShortcuts?: boolean | (() => boolean);
  /** Replaces `document` (tests do). */
  document?: ShortcutDocument;
  /** True on macOS, where `Mod` is Cmd. Default: read from the browser. */
  mac?: boolean;
  /** The clock, in milliseconds. Default `Date.now`. */
  now?: () => number;
}

export interface Shortcuts {
  /** Listens to `keydown` on the document and answers the function that stops listening. */
  attach(): () => void;
  /** Handles one `keydown`; true when a binding ran. For a product that wires the event itself. */
  handle(event: KeyboardEvent): boolean;
  /** Forgets a half-typed sequence. */
  reset(): void;
}

interface Step {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
  meta: boolean;
  /** `KeyboardEvent.key`, lower-cased when it is a letter. */
  key: string;
  /** The step is one printable character with no Ctrl, Alt or Meta. */
  character: boolean;
}

const named = /^(?:[A-Z][A-Za-z0-9]{1,15})$/;

/** Whether the browser reports macOS (or iOS, where Cmd is the main modifier). */
export function isMacPlatform(): boolean {
  const nav = (globalThis as { navigator?: { userAgentData?: { platform?: string }; platform?: string } }).navigator;
  return /mac|iphone|ipad|ipod/i.test(nav?.userAgentData?.platform ?? nav?.platform ?? '');
}

/** Parses one binding string into its steps. Throws `TypeError` for a string it cannot read. */
export function parseKeys(keys: string, mac = isMacPlatform()): Step[] {
  if (typeof keys !== 'string' || keys.trim() === '' || keys !== keys.trim() || /\s{2,}/.test(keys)) throw new TypeError(`"${String(keys)}" is not a shortcut: write steps separated by one space.`);
  return keys.split(' ').map((text) => {
    const parts = text === '+' ? ['+'] : text.split('+');
    if (parts.some((part) => part === '')) throw new TypeError(`"${text}" is not a shortcut step: write the plus key as Plus.`);
    const step: Step = { ctrl: false, alt: false, shift: false, meta: false, key: '', character: false };
    const key = parts.pop()!;
    for (const modifier of parts) {
      if (modifier === 'Mod') step[mac ? 'meta' : 'ctrl'] = true;
      else if (modifier === 'Ctrl') step.ctrl = true;
      else if (modifier === 'Alt') step.alt = true;
      else if (modifier === 'Shift') step.shift = true;
      else if (modifier === 'Meta') step.meta = true;
      else throw new TypeError(`"${modifier}" is not a modifier: use Mod, Ctrl, Alt, Shift or Meta.`);
    }
    const resolved = key === 'Plus' ? '+' : key === 'Space' ? ' ' : key;
    if ([...resolved].length === 1) step.key = resolved.toLowerCase();
    else if (named.test(resolved)) step.key = resolved;
    else throw new TypeError(`"${key}" is not a key: use one character or a KeyboardEvent.key name such as Enter.`);
    // One printable character, nothing but Shift held with it: typing it is what the person does in a text field too.
    step.character = [...step.key].length === 1 && step.key !== ' ' && !step.ctrl && !step.alt && !step.meta;
    return step;
  });
}

/** True for a character key shortcut: a binding with a step that is one printable character with no Ctrl, Alt or Meta. */
export function isCharacterShortcut(keys: string): boolean {
  return parseKeys(keys, false).some((step) => step.character);
}

/** One part of a shortcut as shown: a key, or the word between the steps of a sequence. */
export type ShortcutPart = { type: 'key'; text: string } | { type: 'then' };

const glyphs: Record<string, string> = { ArrowUp: '\u2191', ArrowDown: '\u2193', ArrowLeft: '\u2190', ArrowRight: '\u2192', Escape: 'Esc' };

/**
 * The parts to draw as `<kbd>` elements: `Mod+K` is Ctrl and K (the Cmd symbol and K on macOS); `g e` is G, then, E. The
 * word "then" is the product's to translate (`kit.palette.key_then` for the palette).
 */
export function describeKeys(keys: string, options: { mac?: boolean } = {}): ShortcutPart[] {
  const mac = options.mac ?? isMacPlatform();
  const parts: ShortcutPart[] = [];
  parseKeys(keys, mac).forEach((step, index) => {
    if (index > 0) parts.push({ type: 'then' });
    const shown: string[] = [];
    // The macOS symbols: control, option, shift and command.
    if (step.ctrl) shown.push(mac ? '\u2303' : 'Ctrl');
    if (step.alt) shown.push(mac ? '\u2325' : 'Alt');
    if (step.shift) shown.push(mac ? '\u21e7' : 'Shift');
    if (step.meta) shown.push(mac ? '\u2318' : 'Meta');
    shown.push(glyphs[step.key] ?? (step.key === ' ' ? 'Space' : [...step.key].length === 1 ? step.key.toUpperCase() : step.key));
    for (const text of shown) parts.push({ type: 'key', text });
  });
  return parts;
}

const ariaNames: Record<string, string> = { ' ': 'Space' };

/**
 * The value of `aria-keyshortcuts` for a binding of one step (`Control+K`, `Meta+K`), or `undefined` for a sequence, which
 * the attribute cannot express (a space there separates alternatives).
 */
export function ariaKeys(keys: string, options: { mac?: boolean } = {}): string | undefined {
  const steps = parseKeys(keys, options.mac ?? isMacPlatform());
  if (steps.length !== 1) return undefined;
  const [step] = steps;
  const names = [step!.ctrl ? 'Control' : '', step!.alt ? 'Alt' : '', step!.shift ? 'Shift' : '', step!.meta ? 'Meta' : ''].filter(Boolean);
  const key = ariaNames[step!.key] ?? ([...step!.key].length === 1 ? step!.key.toUpperCase() : step!.key);
  return [...names, key].join('+');
}

function typing(element: Element | null | undefined): boolean {
  if (!element) return false;
  const tag = element.localName;
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  const editable = element as { isContentEditable?: boolean };
  if (editable.isContentEditable) return true;
  const attribute = element.getAttribute?.('contenteditable');
  return attribute !== null && attribute !== undefined && attribute !== 'false';
}

const same = (a: Step, b: Step) => a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta && a.key === b.key;

function matches(step: Step, event: KeyboardEvent): boolean {
  if (event.ctrlKey !== step.ctrl || event.altKey !== step.alt || event.metaKey !== step.meta) return false;
  const pressed = typeof event.key === 'string' ? event.key : '';
  const single = [...pressed].length === 1;
  const key = single ? pressed.toLowerCase() : pressed;
  // Shift is part of a printable character already (the `?` of Shift+/): a character step names the character, so only a
  // step that writes Shift, or a named key, compares it.
  if (!(step.character && !step.shift) && event.shiftKey !== step.shift) return false;
  if (key === step.key) return true;
  // AltGr reports Ctrl and Alt together on Windows and Linux: the character it types (the euro sign of AltGr+E) is the
  // person's, so a Ctrl+Alt step never takes it by its physical key.
  if (step.ctrl && step.alt && event.getModifierState?.('AltGraph') === true) return false;
  // With Alt (or Option) a letter key produces another character: the physical key still names it.
  const code = typeof event.code === 'string' ? event.code : '';
  return (step.alt || step.ctrl || step.meta) && [...step.key].length === 1 && /^[a-z0-9]$/.test(step.key) && (code === `Key${step.key.toUpperCase()}` || code === `Digit${step.key}`);
}

const isModifierKey = (key: string) => key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'AltGraph' || key === 'CapsLock' || key === 'Dead';

/**
 * Binds the shortcuts. Throws `TypeError` for an unreadable binding, a duplicate id or keys, and a binding that is the
 * start of another (`g` and `g e`): a sequence needs its own first key.
 */
export function createShortcuts(options: ShortcutsOptions): Shortcuts {
  if (!options || !Array.isArray(options.bindings)) throw new TypeError('createShortcuts needs bindings.');
  const mac = options.mac ?? isMacPlatform();
  const now = options.now ?? Date.now;
  const doc = options.document ?? (globalThis as { document?: ShortcutDocument }).document;
  const bound = options.bindings.map((binding) => {
    if (!binding || typeof binding.id !== 'string' || binding.id === '' || typeof binding.run !== 'function') throw new TypeError('A binding has an id and a run function.');
    const steps = parseKeys(binding.keys, mac);
    // `bare`: a step without Ctrl, Alt or Meta, which a text field needs for itself (Enter, Space, an arrow, a letter).
    return { binding, steps, character: steps.some((step) => step.character), bare: steps.some((step) => !step.ctrl && !step.alt && !step.meta) };
  });
  const seen = new Set<string>();
  for (const { binding } of bound) {
    if (seen.has(binding.id)) throw new TypeError(`The binding id "${binding.id}" is used twice.`);
    seen.add(binding.id);
  }
  for (const left of bound) {
    for (const right of bound) {
      if (left === right) continue;
      const prefix = left.steps.length <= right.steps.length && left.steps.every((step, index) => same(step, right.steps[index]!));
      if (prefix) throw new TypeError(`The keys of "${left.binding.id}" are the start of those of "${right.binding.id}" or the same: give each binding its own.`);
    }
  }
  const flag = (value: boolean | (() => boolean) | undefined, fallback: boolean) => (typeof value === 'function' ? value() === true : (value ?? fallback));
  // The keys typed so far of a sequence, and when the last one came.
  let pending: Step[] = [];
  let last = 0;

  function modalOpen(): boolean {
    for (const dialog of Array.from(doc?.querySelectorAll('dialog[open]') ?? [])) {
      if (dialog.classList.contains(paletteDialogClass)) continue;
      let modal: boolean;
      try {
        modal = dialog.matches(':modal');
      } catch {
        // No `:modal` (jsdom, an old browser): the Kit's own dialogs say aria-modal.
        modal = dialog.getAttribute('aria-modal') === 'true';
      }
      if (modal) return true;
    }
    return false;
  }

  function reset() {
    pending = [];
  }

  function handle(event: KeyboardEvent): boolean {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return false;
    if (typeof event.key !== 'string' || isModifierKey(event.key)) return false;
    if (!flag(options.enabled, true) || modalOpen()) {
      reset();
      return false;
    }
    const target = (event.target as Element | null) ?? doc?.activeElement;
    const inField = typing(target) || typing(doc?.activeElement);
    const characters = flag(options.characterShortcuts, false);
    // A key outside the sequence in progress, or one that came too late, starts over.
    const time = now();
    if (pending.length > 0 && time - last > sequenceGapMs) reset();
    const candidates = bound.filter(({ character, bare }) => (!character || characters) && !(bare && inField));
    let step: Step | undefined;
    // The step this event completes, among the steps of the candidates.
    const next = (steps: Step[]) => steps[pending.length];
    const continuing = candidates.filter(({ steps }) => pending.length < steps.length && pending.every((earlier, index) => same(earlier, steps[index]!)) && matches(next(steps)!, event));
    if (continuing.length === 0 && pending.length > 0) {
      // Not the next key of the sequence: forget it and read this key as the start of one.
      reset();
      return handle(event);
    }
    if (continuing.length === 0) return false;
    step = next(continuing[0]!.steps);
    const done = continuing.find(({ steps }) => steps.length === pending.length + 1);
    if (!done) {
      pending = [...pending, step!];
      last = time;
      return true;
    }
    reset();
    if (done.binding.preventDefault !== false) event.preventDefault();
    done.binding.run(event);
    return true;
  }

  return {
    handle,
    reset,
    attach() {
      if (!doc) return () => undefined;
      const listener = (event: KeyboardEvent) => void handle(event);
      doc.addEventListener('keydown', listener);
      return () => {
        doc.removeEventListener('keydown', listener);
        reset();
      };
    },
  };
}
