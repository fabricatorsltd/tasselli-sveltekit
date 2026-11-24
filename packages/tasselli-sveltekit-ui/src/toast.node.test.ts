import { describe, expect, it, vi } from 'vitest';
import { PausableTimer, createToaster, toastDismissible, toastShouldPause } from './toast.js';

describe('createToaster', () => {
  it('shows one message at a time and gives every show a new serial', () => {
    const toaster = createToaster();
    const first = toaster.show('Saved');
    const second = toaster.show('Saved');
    expect(second).toBeGreaterThan(first);
    expect(toaster.current()).toMatchObject({ text: 'Saved', serial: second, kind: 'status', duration: 6000 });
  });

  it('keeps a toast with an action until it is dealt with, unless a duration is given', () => {
    const toaster = createToaster();
    const action = { label: 'Undo', run: () => {} };
    toaster.show('Deleted', { action });
    expect(toaster.current()?.duration).toBe(0);
    toaster.show('Deleted', { action, duration: Number.NaN });
    expect(toaster.current()?.duration).toBe(0);
    toaster.show('Deleted', { action, duration: 9000 });
    expect(toaster.current()?.duration).toBe(9000);
  });

  it('notifies listeners on every change and stops after unsubscribe', () => {
    const toaster = createToaster();
    const listener = vi.fn();
    const stop = toaster.subscribe(listener);
    toaster.show('a');
    toaster.dismiss();
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    toaster.show('b');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('clears only the message of the given serial', () => {
    const toaster = createToaster();
    const old = toaster.show('old');
    toaster.show('new');
    toaster.clear(old);
    expect(toaster.current()?.text).toBe('new');
    toaster.clear(undefined);
    expect(toaster.current()?.text).toBe('new');
    toaster.clear(toaster.current()?.serial);
    expect(toaster.current()).toBeUndefined();
  });

  it('ends a message with the page, except one kept for one navigation', () => {
    const toaster = createToaster();
    toaster.show('gone');
    toaster.clearOnNavigation();
    expect(toaster.current()).toBeUndefined();
    toaster.show('kept', { keepOnNavigation: true });
    toaster.clearOnNavigation();
    expect(toaster.current()?.text).toBe('kept');
    toaster.clearOnNavigation();
    expect(toaster.current()).toBeUndefined();
  });

  it('keeps toasters apart: no state is shared between two of them', () => {
    const a = createToaster();
    const b = createToaster();
    a.show('only a');
    expect(b.current()).toBeUndefined();
  });

  it('falls back to the default duration for a non-finite one and clamps a negative one', () => {
    const toaster = createToaster();
    toaster.show('x', { duration: Number.NaN });
    expect(toaster.current()?.duration).toBe(6000);
    toaster.show('x', { duration: -5 });
    expect(toaster.current()?.duration).toBe(0);
  });

  it('cannot be dismissed while its action runs', () => {
    const toaster = createToaster();
    toaster.show('Undo?', { action: { label: 'Undo', run() {}, pending: true } });
    expect(toastDismissible(toaster.current())).toBe(false);
    toaster.show('Done');
    expect(toastDismissible(toaster.current())).toBe(true);
    expect(toastDismissible(undefined)).toBe(false);
  });
});

describe('PausableTimer', () => {
  function clock() {
    let now = 0;
    const tasks: { at: number; run: () => void; id: number }[] = [];
    let id = 0;
    return {
      timer: new PausableTimer(
        () => now,
        (run, delay) => {
          tasks.push({ at: now + delay, run, id: ++id });
          return id as unknown as ReturnType<typeof setTimeout>;
        },
        (handle) => {
          const index = tasks.findIndex((task) => task.id === (handle as unknown as number));
          if (index >= 0) tasks.splice(index, 1);
        },
      ),
      advance(ms: number) {
        now += ms;
        for (const task of tasks.filter((entry) => entry.at <= now)) {
          tasks.splice(tasks.indexOf(task), 1);
          task.run();
        }
      },
    };
  }

  it('fires after the duration', () => {
    const { timer, advance } = clock();
    const done = vi.fn();
    timer.start(1000, done);
    advance(999);
    expect(done).not.toHaveBeenCalled();
    advance(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('keeps the remaining time across a pause', () => {
    const { timer, advance } = clock();
    const done = vi.fn();
    timer.start(1000, done);
    advance(400);
    timer.pause();
    advance(5000);
    expect(done).not.toHaveBeenCalled();
    timer.resume();
    advance(599);
    expect(done).not.toHaveBeenCalled();
    advance(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('does nothing after cancel', () => {
    const { timer, advance } = clock();
    const done = vi.fn();
    timer.start(10, done);
    timer.cancel();
    timer.resume();
    advance(100);
    expect(done).not.toHaveBeenCalled();
  });

  it('pauses while hovered or focused', () => {
    expect(toastShouldPause(true, false)).toBe(true);
    expect(toastShouldPause(false, true)).toBe(true);
    expect(toastShouldPause(false, false)).toBe(false);
  });
});
