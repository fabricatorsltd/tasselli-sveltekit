/** Elements the Tab key reaches. Visibility is checked where the browser can answer it. */
const focusable = [
  'a[href]',
  'area[href]',
  'button',
  'input:not([type="hidden"])',
  'select',
  'textarea',
  'summary',
  '[contenteditable=""]',
  '[contenteditable="true"]',
  'audio[controls]',
  'video[controls]',
  '[tabindex]',
].join(',');

export function tabbables(container: ParentNode): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(focusable)].filter((element) => {
    if (element.hasAttribute('disabled') || element.closest('[inert], [hidden]') || element.tabIndex < 0) return false;
    return typeof element.checkVisibility === 'function' ? element.checkVisibility() : true;
  });
}

/** Keeps Tab and Shift+Tab inside `container`. Call from a `keydown` handler; answers true when it moved focus. */
export function wrapTab(event: KeyboardEvent, container: HTMLElement, items: HTMLElement[] = tabbables(container)): boolean {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return false;
  const active = container.ownerDocument.activeElement;
  const first = items[0];
  const last = items[items.length - 1];
  if (!first || !last) {
    event.preventDefault();
    container.focus();
    return true;
  }
  if (event.shiftKey && (active === first || active === container)) {
    event.preventDefault();
    last.focus();
    return true;
  }
  if (!event.shiftKey && active === last) {
    event.preventDefault();
    first.focus();
    return true;
  }
  return false;
}

/** Puts focus back on the element focused before a dialog opened, or on the fallback when that is gone. */
export function restoreFocus(previous: Element | null | undefined, fallback?: () => HTMLElement | null | undefined): void {
  if (previous instanceof HTMLElement && previous.isConnected && !previous.hasAttribute('disabled')) {
    previous.focus();
    return;
  }
  fallback?.()?.focus();
}
