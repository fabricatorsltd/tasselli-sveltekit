import { createRawSnippet } from 'svelte';
import { act, fireEvent, render, screen } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { compile } from 'svelte/compiler';
import CopyValue from './CopyValue.svelte';
import source from './CopyValue.svelte?raw';
import { kitMessagesIt } from './messages-it.js';
import Host from '../test/Host.svelte';

const codes = createRawSnippet(() => ({ render: () => '<ul aria-label="Codes"><li>aaaa</li><li>bbbb</li></ul>' }));

// user-event installs its own clipboard when it is set up: the stand-in goes in after.
function clipboard(writeText = vi.fn(async () => {})) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  return writeText;
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
  document.getSelection()?.removeAllRanges();
});

describe('CopyValue', () => {
  it('shows the value as text with one named button, no download and an empty status region', () => {
    const { container } = render(CopyValue, { props: { name: 'the key', value: '<b>JBSW</b>', class: 'mine' } });
    expect(screen.getByText('<b>JBSW</b>').tagName).toBe('CODE');
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Copy the key']);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(container.querySelector('.kit-copy')?.classList.contains('mine')).toBe(true);
  });

  it('copies the value from the keyboard, says so in the same region and keeps focus on the button', async () => {
    render(CopyValue, { props: { name: 'the key', value: 'JBSW' } });
    const user = userEvent.setup();
    const writeText = clipboard();
    const status = screen.getByRole('status');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(writeText.mock.calls).toEqual([['JBSW']]);
    expect(screen.getByRole('status')).toBe(status);
    expect(status.textContent).toBe('Copied');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy the key' }));
  });

  it('selects what it shows and says to copy by hand when the clipboard is refused', async () => {
    render(CopyValue, { props: { name: 'the codes', value: 'aaaa\nbbbb', children: codes } });
    const user = userEvent.setup();
    clipboard(vi.fn(() => Promise.reject(new Error('denied'))));
    expect(screen.getByRole('list', { name: 'Codes' })).toBeTruthy();
    expect(document.querySelector('.kit-copy code')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Copy the codes' }));
    expect(screen.getByRole('status').textContent).toBe('Copy failed. Select the text and copy it by hand.');
    expect(document.getSelection()?.toString()).toBe('aaaabbbb');
  });

  it('shows the line breaks and the spaces of the value, which a copy by hand takes', () => {
    render(CopyValue, { props: { name: 'the key', value: 'one  two\nthree' } });
    const shown = document.querySelector('.kit-copy__value > code')!;
    // Vitest leaves component styles out: the component's own are put back under the class it rendered with.
    const style = document.createElement('style');
    style.textContent = compile(source, { filename: 'CopyValue.svelte', cssHash: () => [...shown.classList].at(-1)! }).css!.code;
    document.head.append(style);
    try {
      expect(shown.textContent).toBe('one  two\nthree');
      expect(getComputedStyle(shown).whiteSpace).toBe('pre-wrap');
      expect(getComputedStyle(shown.parentElement!).overflowWrap).toBe('anywhere');
    } finally {
      style.remove();
    }
  });

  // Every text the status region came to hold, the empty ones included: what a screen reader is told is the change.
  function spoken() {
    const status = screen.getByRole('status');
    const texts: string[] = [];
    const observer = new MutationObserver(() => texts.push(status.textContent!));
    observer.observe(status, { childList: true, characterData: true, subtree: true });
    return texts;
  }

  it('announces a second press again', async () => {
    render(CopyValue, { props: { name: 'the key', value: 'JBSW' } });
    const user = userEvent.setup();
    clipboard();
    const texts = spoken();
    await user.click(screen.getByRole('button', { name: 'Copy the key' }));
    await user.click(screen.getByRole('button', { name: 'Copy the key' }));
    expect(texts).toEqual(['Copied', '', 'Copied']);
  });

  it('drops what it said of a value once another one comes, also when the copy ends after that', async () => {
    const { rerender } = render(CopyValue, { props: { name: 'the key', value: 'JBSW' } });
    const user = userEvent.setup();
    let end = () => {};
    const writeText = clipboard();
    await user.click(screen.getByRole('button', { name: 'Copy the key' }));
    expect(screen.getByRole('status').textContent).toBe('Copied');
    await rerender({ name: 'the key', value: 'Y3DP' });
    expect(screen.getByRole('status').textContent).toBe('');
    writeText.mockImplementation(() => new Promise<void>((resolve) => (end = resolve)));
    await user.click(screen.getByRole('button', { name: 'Copy the key' }));
    await rerender({ name: 'the key', value: 'EHPK' });
    await act(() => end());
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('says "Copied" for four seconds, and keeps the advice to copy by hand until the next press', async () => {
    render(CopyValue, { props: { name: 'the key', value: 'JBSW' } });
    const writeText = clipboard();
    const button = screen.getByRole('button', { name: 'Copy the key' });
    const status = screen.getByRole('status');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const press = async () => {
        await act(() => fireEvent.click(button));
        await act(() => vi.advanceTimersByTimeAsync(0));
      };
      await press();
      expect(status.textContent).toBe('Copied');
      writeText.mockRejectedValueOnce(new Error('denied'));
      await press();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(status.textContent).toBe('Copy failed. Select the text and copy it by hand.');
      await press();
      expect(status.textContent).toBe('Copied');
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(status.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('builds the file on the press only, saves it under its name and says the download started', async () => {
    const created: Blob[] = [];
    Object.assign(URL, { createObjectURL: (blob: Blob) => (created.push(blob), 'blob:test/1'), revokeObjectURL: vi.fn() });
    const saved: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    try {
      const content = vi.fn(() => 'aaaa\nbbbb\n');
      render(CopyValue, { props: { name: 'the codes', value: 'aaaa\nbbbb', download: { filename: 'codes.txt', content } } });
      expect(content).not.toHaveBeenCalled();
      await userEvent.setup().click(screen.getByRole('button', { name: 'Download .txt with the codes' }));
      expect(content).toHaveBeenCalledTimes(1);
      expect(saved).toEqual(['codes.txt']);
      expect(await created[0]!.text()).toBe('aaaa\nbbbb\n');
      expect(screen.getByRole('status').textContent).toBe('Download started: codes.txt');
    } finally {
      click.mockRestore();
      Reflect.deleteProperty(URL, 'createObjectURL');
      Reflect.deleteProperty(URL, 'revokeObjectURL');
    }
  });

  it('takes its texts from the provider catalog', async () => {
    render(Host, { props: { config: { messages: kitMessagesIt }, copy: { name: 'la chiave', value: 'JBSW' } } });
    const user = userEvent.setup();
    clipboard();
    await user.click(screen.getByRole('button', { name: 'Copia la chiave' }));
    expect(screen.getByRole('status').textContent).toBe('Copiato');
  });
});
