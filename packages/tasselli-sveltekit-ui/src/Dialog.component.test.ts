import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import DialogHost from '../test/DialogHost.svelte';

const state = () => screen.getByTestId('state').textContent;
const element = () => document.querySelector('dialog') as HTMLDialogElement;

describe('Dialog', () => {
  it('stays closed until open is true', () => {
    render(DialogHost, { props: { open: false } });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(element().hasAttribute('open')).toBe(false);
  });

  it('is a labelled and described modal dialog', async () => {
    render(DialogHost, { props: { open: true } });
    const dialog = await screen.findByRole('dialog', { name: 'Rename' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe('Pick a new name.');
  });

  it('adds the ids of describedby after the description', async () => {
    render(DialogHost, { props: { open: true, describedby: 'extra' } });
    const dialog = await screen.findByRole('dialog', { name: 'Rename' });
    const ids = dialog.getAttribute('aria-describedby')!.split(' ');
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe('extra');
  });

  it('ignores a repeated Enter or Space on a button inside, and leaves text entry alone', async () => {
    render(DialogHost, { props: { open: true } });
    const button = await screen.findByRole('button', { name: 'Inside' });
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    button.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    const typing = new KeyboardEvent('keydown', { key: ' ', repeat: true, bubbles: true, cancelable: true });
    screen.getByLabelText('Name').dispatchEvent(typing);
    expect(typing.defaultPrevented).toBe(false);
  });

  it('can be an alertdialog', async () => {
    render(DialogHost, { props: { open: true, role: 'alertdialog' } });
    expect(await screen.findByRole('alertdialog', { name: 'Rename' })).toBeTruthy();
  });

  it('accepts a class on its root', () => {
    render(DialogHost, { props: { open: true, class: 'mine' } });
    expect(element().classList.contains('mine')).toBe(true);
  });

  it('moves focus to the first control of the body, not the close button', async () => {
    render(DialogHost, { props: { open: true } });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Name')));
  });

  it('honors initialFocus as a selector', async () => {
    render(DialogHost, { props: { open: true, initialFocus: '[data-kit-footer] button' } });
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Footer action'));
  });

  it('honors initialFocus as a function', async () => {
    render(DialogHost, { props: { open: true, initialFocus: () => screen.getByRole('button', { name: 'Inside' }) } });
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Inside'));
  });

  it('opens from the bound state and closes with Escape, updating the state and returning focus', async () => {
    const onclose = vi.fn();
    render(DialogHost, { props: { onclose } });
    const user = userEvent.setup();
    const opener = screen.getByTestId('opener');
    await user.click(opener);
    expect(state()).toBe('open');
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Name')));
    // The browser fires cancel, then closes; the stand-in closes the element the same way.
    await fireEvent(element(), new Event('cancel', { cancelable: true }));
    element().close();
    await waitFor(() => expect(state()).toBe('closed'));
    expect(document.activeElement).toBe(opener);
    expect(onclose).toHaveBeenCalledWith('escape');
  });

  it('closes with the close button, naming it from the catalog', async () => {
    const onclose = vi.fn();
    render(DialogHost, { props: { open: true, onclose } });
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Close' }));
    await waitFor(() => expect(state()).toBe('closed'));
    expect(onclose).toHaveBeenCalledWith('close-button');
  });

  it('closes on a click on the backdrop but not on a click inside', async () => {
    const onclose = vi.fn();
    render(DialogHost, { props: { open: true, onclose } });
    const dialog = await screen.findByRole('dialog');
    await fireEvent.pointerDown(screen.getByLabelText('Name'));
    await fireEvent.click(screen.getByLabelText('Name'));
    expect(state()).toBe('open');
    await fireEvent.pointerDown(dialog);
    await fireEvent.click(dialog);
    await waitFor(() => expect(state()).toBe('closed'));
    expect(onclose).toHaveBeenCalledWith('backdrop');
  });

  it('does not treat a drag that ends on the backdrop as a click on it', async () => {
    render(DialogHost, { props: { open: true } });
    const dialog = await screen.findByRole('dialog');
    await fireEvent.pointerDown(screen.getByLabelText('Name'));
    await fireEvent.click(dialog);
    expect(state()).toBe('open');
  });

  describe('oncancel', () => {
    it('runs before the dialog handles the cancel event, and a preventDefault keeps it open', async () => {
      const oncancel = vi.fn((event: Event) => event.preventDefault());
      const onclose = vi.fn();
      render(DialogHost, { props: { open: true, oncancel, onclose } });
      const dialog = await screen.findByRole('dialog');
      const cancel = new Event('cancel', { cancelable: true });
      await fireEvent(dialog, cancel);
      expect(oncancel).toHaveBeenCalledOnce();
      expect(cancel.defaultPrevented).toBe(true);
      expect(state()).toBe('open');
      expect(onclose).not.toHaveBeenCalled();
    });

    it('lets the dialog close when the handler leaves the event alone', async () => {
      const oncancel = vi.fn();
      const onclose = vi.fn();
      render(DialogHost, { props: { open: true, oncancel, onclose } });
      const dialog = await screen.findByRole('dialog');
      await fireEvent(dialog, new Event('cancel', { cancelable: true }));
      element().close();
      await waitFor(() => expect(state()).toBe('closed'));
      expect(oncancel).toHaveBeenCalledOnce();
      expect(onclose).toHaveBeenCalledWith('escape');
    });
  });

  describe('when not dismissible', () => {
    it('cancels Escape and ignores the backdrop, and shows no close button', async () => {
      render(DialogHost, { props: { open: true, dismissible: false } });
      const dialog = await screen.findByRole('dialog');
      const cancel = new Event('cancel', { cancelable: true });
      await fireEvent(dialog, cancel);
      expect(cancel.defaultPrevented).toBe(true);
      const escape = await fireEvent.keyDown(dialog, { key: 'Escape' });
      expect(escape).toBe(false);
      await fireEvent.pointerDown(dialog);
      await fireEvent.click(dialog);
      expect(state()).toBe('open');
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    });
  });

  it('wraps Tab from the last control to the first and Shift+Tab the other way', async () => {
    render(DialogHost, { props: { open: true, closeButton: false } });
    const dialog = await screen.findByRole('dialog');
    const first = screen.getByLabelText('Name');
    const last = screen.getByRole('button', { name: 'Footer action' });
    last.focus();
    expect(await fireEvent.keyDown(last, { key: 'Tab' })).toBe(false);
    expect(document.activeElement).toBe(first);
    expect(await fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);
    // Tab in the middle is left to the browser.
    const middle = screen.getByRole('button', { name: 'Inside' });
    middle.focus();
    expect(await fireEvent.keyDown(middle, { key: 'Tab' })).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it('gives focus to the fallback when the element focused before is gone', async () => {
    const fallback = document.createElement('button');
    document.body.append(fallback);
    render(DialogHost, { props: { returnFocus: () => fallback } });
    const user = userEvent.setup();
    const opener = screen.getByTestId('opener');
    await user.click(opener);
    opener.remove();
    element().close();
    await waitFor(() => expect(state()).toBe('closed'));
    expect(document.activeElement).toBe(fallback);
    fallback.remove();
  });
});
