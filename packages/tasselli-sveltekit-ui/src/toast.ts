export interface ToastAction {
  label: string;
  run: () => void;
  /** While true the action is running: the button is inert and the toast cannot be dismissed with Escape. */
  pending?: boolean;
}

export interface ToastOptions {
  /**
   * Milliseconds before the toast closes itself; `0` keeps it until it is replaced or dismissed. Default 6000, and `0`
   * for a toast with an action: a control that disappears on a timer cannot be reached by everyone (WCAG 2.2.1).
   */
  duration?: number;
  action?: ToastAction;
  /** `alert` is announced at once (assertive); `status` politely. Default `status`. */
  kind?: 'status' | 'alert';
  /** A toast raised right before a client-side navigation survives that one navigation. */
  keepOnNavigation?: boolean;
  /** Where focus goes when the person dismisses the toast from inside it. Default: the element focused before. */
  restoreFocus?: () => void;
}

export interface ToastRecord {
  readonly text: string;
  /** Every `show` gets a new serial, so an identical text is announced again. */
  readonly serial: number;
  readonly duration: number;
  readonly kind: 'status' | 'alert';
  readonly action: ToastAction | undefined;
  readonly keepOnNavigation: boolean;
  readonly restoreFocus: (() => void) | undefined;
}

/**
 * One transient message at a time. Create one toaster per application, in the root layout, and pass it to
 * `<UiProvider>`: a module-level toaster would be shared by every request on the server.
 */
export interface Toaster {
  /** Shows a message and answers its serial. */
  show(text: string, options?: ToastOptions): number;
  /** Clears the message with this serial, if it is still the one shown (a component's own cleanup). */
  clear(serial: number | undefined): void;
  dismiss(): void;
  /** Call on every client-side navigation: a message ends with the page, except one marked `keepOnNavigation`. */
  clearOnNavigation(): void;
  /** The message shown, or `undefined`. */
  current(): ToastRecord | undefined;
  /** Calls `listener` after each change; answers the function that stops listening. */
  subscribe(listener: () => void): () => void;
}

export const defaultToastDuration = 6000;

export function createToaster(): Toaster {
  let record: ToastRecord | undefined;
  let serial = 0;
  const listeners = new Set<() => void>();
  const set = (next: ToastRecord | undefined) => {
    record = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    show(text, { duration, action, kind = 'status', keepOnNavigation = false, restoreFocus }: ToastOptions = {}) {
      serial += 1;
      const fallback = action ? 0 : defaultToastDuration;
      const ms = duration === undefined || !Number.isFinite(duration) ? fallback : Math.max(0, duration);
      set({ text, serial, duration: ms, kind, action, keepOnNavigation, restoreFocus });
      return serial;
    },
    clear(target) {
      if (target !== undefined && record?.serial === target) set(undefined);
    },
    dismiss() {
      if (record) set(undefined);
    },
    clearOnNavigation() {
      if (!record) return;
      if (record.keepOnNavigation) set({ ...record, keepOnNavigation: false });
      else set(undefined);
    },
    current: () => record,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** A running action cannot be dismissed with Escape: its outcome replaces the toast. */
export function toastDismissible(record: ToastRecord | undefined): boolean {
  return record !== undefined && !record.action?.pending;
}

/** The deadline runs only while the pointer is away and focus is outside the toast. */
export function toastShouldPause(hovered: boolean, focusWithin: boolean): boolean {
  return hovered || focusWithin;
}

/** A timer that can be paused and resumed, with the clock and the scheduler injectable for tests. */
export class PausableTimer {
  #handle: ReturnType<typeof setTimeout> | undefined;
  #remaining = 0;
  #startedAt = 0;
  #elapsed: (() => void) | undefined;
  readonly #now: () => number;
  readonly #schedule: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  readonly #cancel: (handle: ReturnType<typeof setTimeout>) => void;

  constructor(
    now: () => number = () => Date.now(),
    schedule: (callback: () => void, delay: number) => ReturnType<typeof setTimeout> = (callback, delay) => setTimeout(callback, delay),
    cancel: (handle: ReturnType<typeof setTimeout>) => void = (handle) => clearTimeout(handle),
  ) {
    this.#now = now;
    this.#schedule = schedule;
    this.#cancel = cancel;
  }

  start(duration: number, elapsed: () => void): void {
    this.cancel();
    this.#remaining = Math.max(0, duration);
    this.#elapsed = elapsed;
    this.#arm();
  }

  pause(): void {
    if (this.#handle === undefined) return;
    this.#cancel(this.#handle);
    this.#handle = undefined;
    this.#remaining = Math.max(0, this.#remaining - (this.#now() - this.#startedAt));
  }

  resume(): void {
    if (this.#handle === undefined && this.#elapsed) this.#arm();
  }

  cancel(): void {
    if (this.#handle !== undefined) this.#cancel(this.#handle);
    this.#handle = undefined;
    this.#remaining = 0;
    this.#elapsed = undefined;
  }

  #arm(): void {
    if (!this.#elapsed) return;
    this.#startedAt = this.#now();
    this.#handle = this.#schedule(() => {
      const elapsed = this.#elapsed;
      this.#handle = undefined;
      this.#elapsed = undefined;
      this.#remaining = 0;
      elapsed?.();
    }, this.#remaining);
  }
}
