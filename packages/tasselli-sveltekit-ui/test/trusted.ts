// jsdom marks every event a test dispatches as untrusted, and the shift skip only takes trusted presses. This
// dispatches an event marked trusted through jsdom's own implementation, as a browser does for a real key press.
// Tests only.
import { createRequire } from 'node:module';

interface Impl {
  isTrusted: boolean;
  _dispatch(event: Impl): boolean;
}
const { implForWrapper } = createRequire(import.meta.url)('jsdom/lib/generated/idl/utils.js') as { implForWrapper: (wrapper: object) => Impl };

/** Dispatches `event` on `target` with `isTrusted` true; answers false when a listener cancelled it. */
export function dispatchTrusted(target: EventTarget, event: Event): boolean {
  const impl = implForWrapper(event);
  impl.isTrusted = true;
  return implForWrapper(target)._dispatch(impl);
}

/** A key event on `target` as a person presses it. */
export function key(target: HTMLElement, type: 'keydown' | 'keyup', init: KeyboardEventInit): boolean {
  return dispatchTrusted(target, new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }));
}

/** Shift+Enter on `target`: a trusted keydown, then a trusted keyup. */
export function shiftEnter(target: HTMLElement): void {
  key(target, 'keydown', { key: 'Enter', shiftKey: true });
  key(target, 'keyup', { key: 'Enter', shiftKey: true });
}
