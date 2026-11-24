// jsdom has no HTMLDialogElement.showModal or close. This stand-in sets and removes the `open` attribute and fires
// `close`, which is all the component tests rely on. The modal behavior itself (inert page, Escape, focus return, top
// layer) is NOT simulated: the real-browser spec in fixtures/ui-site proves it in Chromium.
import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/svelte';

const dialog = window.HTMLDialogElement.prototype;
dialog.showModal = function showModal(this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
dialog.close = function close(this: HTMLDialogElement) {
  if (!this.hasAttribute('open')) return;
  this.removeAttribute('open');
  // Like a browser, the event is queued, not dispatched before close() returns.
  queueMicrotask(() => this.dispatchEvent(new Event('close')));
};

afterEach(() => cleanup());
