import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { kitMessagesIt } from './messages-it.js';
import type { PaletteCommand, PaletteItem, PaletteSearchAnswer, PaletteUsageList } from './props.js';
import PaletteHost from '../test/PaletteHost.svelte';

const state = () => screen.getByTestId('state').textContent;
const input = () => screen.getByRole('combobox') as HTMLInputElement;
const options = () => screen.queryAllByRole('option');
const names = () => options().map((option) => option.querySelector('.kit-palette__title')?.textContent);

const result = (id: string, group = 'orders', extra: Record<string, unknown> = {}) => ({ type: 'order', id, title: `Order ${id}`, subtitle: null, link: `/orders/${id}`, group, ...extra });
const answer = (...results: ReturnType<typeof result>[]): PaletteSearchAnswer => ({ results, incomplete: [] });
const used = (kind: 'page' | 'action' | 'record', id: string, title = id) => ({ kind, id, title, subtitle: null, link: `/${id}` });
const list = (...items: ReturnType<typeof used>[]): PaletteUsageList => ({ items });
const commands: PaletteCommand[] = [
  { id: 'orders', title: 'Orders', link: '/orders', shortcut: 'g o', usage: { kind: 'page', id: 'orders.list' } },
  { id: 'new-invoice', title: 'New invoice', subtitle: 'Create a draft', keywords: ['billing'], shortcut: 'Mod+Shift+I', usage: { kind: 'action', id: 'invoice.create' } },
  { id: 'settings', title: 'Settings', link: '/settings' },
];

// A search whose answers the test settles by hand.
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => ((resolve = done), (reject = fail)));
  return { promise, resolve, reject };
}

describe('CommandPalette', () => {
  it('is a combobox with a listbox popup inside a labelled dialog, and takes the focus', async () => {
    render(PaletteHost, { props: { commands } });
    const dialog = await screen.findByRole('dialog', { name: 'Search' });
    expect(dialog.classList.contains('kit-palette')).toBe(true);
    const box = input();
    expect(box.getAttribute('aria-expanded')).toBe('true');
    expect(box.getAttribute('aria-autocomplete')).toBe('list');
    expect(box.getAttribute('aria-label')).toBe('Search or run a command');
    const listbox = screen.getByRole('listbox');
    expect(box.getAttribute('aria-controls')).toBe(listbox.id);
    expect(box.getAttribute('aria-activedescendant')).toBe(options()[0]!.id);
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect(listbox.getAttribute('aria-busy')).toBe('false');
  });

  it('renders nothing while closed and starts clean when it opens again', async () => {
    const user = userEvent.setup();
    render(PaletteHost, { props: { open: false, commands } });
    expect(screen.queryByRole('combobox')).toBeNull();
    await user.click(screen.getByTestId('opener'));
    await user.type(await screen.findByRole('combobox'), 'ord');
    expect(input().value).toBe('ord');
    await fireEvent(document.querySelector('dialog')!, new Event('cancel', { cancelable: false }));
    (document.querySelector('dialog') as HTMLDialogElement).close();
    await waitFor(() => expect(state()).toBe('closed'));
    await user.click(screen.getByTestId('opener'));
    expect((await screen.findByRole('combobox') as HTMLInputElement).value).toBe('');
  });

  it('shows Frequently used and Recent from the usage lists, five each and without a repeat, then the commands', async () => {
    const frequent = vi.fn().mockResolvedValue(list(...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => used('record', `order:${id}`, `Order ${id}`))));
    const recent = vi.fn().mockResolvedValue(list(used('record', 'order:a', 'Order a'), ...['g', 'h', 'i', 'j', 'k', 'l'].map((id) => used('page', `p.${id}`, `Page ${id}`))));
    render(PaletteHost, { props: { commands, frequent, recent } });
    await waitFor(() => expect(options().length).toBeGreaterThan(3));
    const groups = screen.getAllByRole('group').map((group) => within(group).getAllByRole('option').length);
    expect(groups).toEqual([5, 5, 3]);
    expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-labelledby')).every((labelled) => document.getElementById(labelled!) !== null)).toBe(true);
    expect(screen.getByText('Frequently used')).toBeTruthy();
    expect(screen.getByText('Recent')).toBeTruthy();
    expect(names().filter((name) => name === 'Order a')).toHaveLength(1);
    expect(frequent).toHaveBeenCalledOnce();
    expect(frequent.mock.calls[0]![0]).toBeInstanceOf(AbortSignal);
  });

  it('leaves out of Commands a command whose usage key is already listed', async () => {
    const frequent = vi.fn().mockResolvedValue(list(used('page', 'orders.list', 'Orders list')));
    render(PaletteHost, { props: { commands, frequent } });
    await waitFor(() => expect(names()).toContain('Orders list'));
    expect(names()).not.toContain('Orders');
    expect(names()).toContain('New invoice');
  });

  it('keeps the commands when the usage lists fail', async () => {
    const frequent = vi.fn().mockRejectedValue(new Error('down'));
    render(PaletteHost, { props: { commands, frequent } });
    await waitFor(() => expect(frequent).toHaveBeenCalled());
    expect(names()).toEqual(['Orders', 'New invoice', 'Settings']);
  });

  it('searches a text of the minimum length, groups the results in the order they came and puts matching commands first', async () => {
    const search = vi.fn().mockResolvedValue(answer(result('8812', 'orders'), result('8813', 'invoices'), result('8814', 'orders')));
    render(PaletteHost, { props: { commands, search, groupLabel: (group: string) => ({ orders: 'Orders', invoices: 'Invoices' })[group] ?? group } });
    const user = userEvent.setup();
    await user.type(input(), 'o');
    expect(search).not.toHaveBeenCalled();
    await user.type(input(), 'r');
    await waitFor(() => expect(search).toHaveBeenCalledOnce());
    expect(search.mock.calls[0]![0]).toBe('or');
    await waitFor(() => expect(names()).toEqual(['Orders', 'Order 8812', 'Order 8814', 'Order 8813']));
    expect(screen.getAllByRole('group').map((group) => group.querySelector('.kit-palette__heading')?.textContent?.trim())).toEqual(['Commands', 'Orders', 'Invoices']);
  });

  it('matches commands by title, subtitle and keywords without marks or case, and sends a trimmed, collapsed text', async () => {
    const search = vi.fn().mockResolvedValue(answer());
    render(PaletteHost, { props: { commands, search } });
    const user = userEvent.setup();
    await user.type(input(), '  BILLING  ');
    await waitFor(() => expect(names()).toEqual(['New invoice']));
    await user.clear(input());
    await user.type(input(), 'create  draft');
    await waitFor(() => expect(names()).toEqual(['New invoice']));
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('create draft', expect.any(AbortSignal)));
  });

  it('aborts the search in flight when the text changes, and ignores the late answer', async () => {
    const first = deferred<PaletteSearchAnswer>();
    const second = deferred<PaletteSearchAnswer>();
    const search = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(PaletteHost, { props: { search } });
    const user = userEvent.setup();
    await user.type(input(), 'ab');
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
    const stale = search.mock.calls[0]![1] as AbortSignal;
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true');
    await user.type(input(), 'c');
    await waitFor(() => expect(search).toHaveBeenCalledTimes(2));
    expect(stale.aborted).toBe(true);
    first.resolve(answer(result('1')));
    second.resolve(answer(result('2')));
    await waitFor(() => expect(names()).toEqual(['Order 2']));
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('false');
  });

  it('closing the palette aborts any request in flight', async () => {
    const pending = deferred<PaletteSearchAnswer>();
    const search = vi.fn().mockReturnValue(pending.promise);
    render(PaletteHost, { props: { search } });
    await userEvent.setup().type(input(), 'abc');
    await waitFor(() => expect(search).toHaveBeenCalled());
    const signal = search.mock.calls[0]![1] as AbortSignal;
    (document.querySelector('dialog') as HTMLDialogElement).close();
    await waitFor(() => expect(state()).toBe('closed'));
    expect(signal.aborted).toBe(true);
  });

  it('moves the active option with Up and Down, wraps both ways and follows it with aria-activedescendant', async () => {
    render(PaletteHost, { props: { commands } });
    const user = userEvent.setup();
    const box = input();
    const selected = () => options().findIndex((option) => option.getAttribute('aria-selected') === 'true');
    expect(selected()).toBe(0);
    await user.keyboard('{ArrowDown}');
    expect(selected()).toBe(1);
    expect(box.getAttribute('aria-activedescendant')).toBe(options()[1]!.id);
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(selected()).toBe(0);
    await user.keyboard('{ArrowUp}');
    expect(selected()).toBe(2);
    expect(options().filter((option) => option.getAttribute('aria-selected') === 'true')).toHaveLength(1);
    expect(document.activeElement).toBe(box);
  });

  it('leaves Home and End to the text field', async () => {
    render(PaletteHost, { props: { commands } });
    for (const key of ['Home', 'End']) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      input().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
  });

  it('chooses the active option with Enter or a click, closes and hands the item over', async () => {
    const onselect = vi.fn<(item: PaletteItem) => void>();
    const search = vi.fn().mockResolvedValue(answer(result('8812')));
    render(PaletteHost, { props: { commands, search, onselect } });
    const user = userEvent.setup();
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onselect).toHaveBeenCalledOnce();
    expect(onselect.mock.calls[0]![0]).toMatchObject({ source: 'command', id: 'new-invoice', usage: { kind: 'action', id: 'invoice.create' }, shortcut: 'Mod+Shift+I' });
    await waitFor(() => expect(state()).toBe('closed'));

    await user.click(screen.getByTestId('opener'));
    await user.type(await screen.findByRole('combobox'), 'order 88');
    await waitFor(() => expect(screen.getByText('Order 8812')).toBeTruthy());
    await user.click(screen.getByText('Order 8812'));
    expect(onselect.mock.calls[1]![0]).toMatchObject({ source: 'result', id: 'order:8812', link: '/orders/8812', group: 'orders', usage: { kind: 'record', id: 'order:8812' } });
    expect(document.activeElement === document.body || state() === 'closed').toBe(true);
  });

  it('keeps focus in the input when an option is pressed', async () => {
    render(PaletteHost, { props: { commands } });
    const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    options()[1]!.dispatchEvent(press);
    expect(press.defaultPrevented).toBe(true);
  });

  it('does nothing on Enter when there is no option', async () => {
    const onselect = vi.fn();
    render(PaletteHost, { props: { onselect } });
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    input().dispatchEvent(event);
    expect(onselect).not.toHaveBeenCalled();
    expect(state()).toBe('open');
  });

  describe('Escape', () => {
    it('clears a non-empty input without closing, and stops the key before the dialog sees it', async () => {
      render(PaletteHost, { props: { commands } });
      const user = userEvent.setup();
      await user.type(input(), 'ord');
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      const stop = vi.spyOn(escape, 'stopPropagation');
      input().dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(true);
      expect(stop).toHaveBeenCalledOnce();
      await waitFor(() => expect(input().value).toBe(''));
      expect(state()).toBe('open');
      expect(document.activeElement).toBe(input());
    });

    it('lets an empty input close the dialog: the key is not stopped and a cancel is not prevented', async () => {
      render(PaletteHost, { props: { commands } });
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      const stop = vi.spyOn(escape, 'stopPropagation');
      input().dispatchEvent(escape);
      expect(escape.defaultPrevented).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      const cancel = new Event('cancel', { cancelable: true });
      await fireEvent(document.querySelector('dialog')!, cancel);
      expect(cancel.defaultPrevented).toBe(false);
      (document.querySelector('dialog') as HTMLDialogElement).close();
      await waitFor(() => expect(state()).toBe('closed'));
    });

    it('guards a cancel event too while there is text', async () => {
      render(PaletteHost, { props: { commands } });
      await userEvent.setup().type(input(), 'ord');
      const cancel = new Event('cancel', { cancelable: true });
      await fireEvent(document.querySelector('dialog')!, cancel);
      expect(cancel.defaultPrevented).toBe(true);
      await waitFor(() => expect(input().value).toBe(''));
      expect(state()).toBe('open');
    });
  });

  it('says so when nothing matches, when the text is too short for a search and when the search failed', async () => {
    const search = vi.fn().mockResolvedValueOnce(answer()).mockRejectedValueOnce(new Error('down'));
    render(PaletteHost, { props: { search } });
    const user = userEvent.setup();
    const note = { selector: '.kit-palette__note' };
    expect(screen.getByText('Type to search.', note)).toBeTruthy();
    await user.type(input(), 'a');
    expect(screen.getByText('Type to search.', note)).toBeTruthy();
    await user.type(input(), 'b');
    await waitFor(() => expect(screen.getByText('No results for this search.', note)).toBeTruthy());
    await user.type(input(), 'c');
    await waitFor(() => expect(screen.getByText('The search is not available right now. Try again.', note)).toBeTruthy());
  });

  it('says some results could not be loaded without naming a provider', async () => {
    const search = vi.fn().mockResolvedValue({ results: [result('1')], incomplete: ['products'] });
    render(PaletteHost, { props: { search } });
    await userEvent.setup().type(input(), 'ab');
    await waitFor(() => expect(screen.getByText('Some results could not be loaded.', { selector: '.kit-palette__note' })).toBeTruthy());
    expect(document.body.textContent).not.toContain('products');
  });

  it('announces the count politely once the results settle', async () => {
    const search = vi.fn().mockResolvedValueOnce(answer(result('1'))).mockResolvedValueOnce(answer(result('1'), result('2')));
    render(PaletteHost, { props: { search } });
    const live = document.querySelector('.kit-palette__live')!;
    expect(live.getAttribute('aria-live')).toBe('polite');
    expect(live.getAttribute('role')).toBe('status');
    const user = userEvent.setup();
    await user.type(input(), 'ab');
    await waitFor(() => expect(live.textContent).toBe('1 result'));
    await user.type(input(), 'c');
    // The second answer waits out the second since the first announcement.
    await waitFor(() => expect(live.textContent).toBe('2 results'), { timeout: 2_500 });
  });

  it('announces a failed search through the same live region, after the same wait', async () => {
    const search = vi.fn().mockResolvedValueOnce(answer(result('1'))).mockRejectedValueOnce(new Error('down'));
    render(PaletteHost, { props: { search } });
    const live = document.querySelector('.kit-palette__live')!;
    const user = userEvent.setup();
    await user.type(input(), 'ab');
    await waitFor(() => expect(live.textContent).toBe('1 result'));
    await user.type(input(), 'c');
    await waitFor(() => expect(screen.getByText('The search is not available right now. Try again.', { selector: '.kit-palette__note' })).toBeTruthy());
    expect(live.textContent, 'not before a second has passed since the last announcement').toBe('1 result');
    await waitFor(() => expect(live.textContent).toBe('The search is not available right now. Try again.'), { timeout: 2_500 });
  });

  it('shows an item once when its key repeats: two commands of one id, a result sent twice', async () => {
    const twice = [...commands, { id: 'orders', title: 'Orders again', link: '/other' }];
    const search = vi.fn().mockResolvedValue(answer(result('1'), result('1'), result('2')));
    render(PaletteHost, { props: { commands: twice, search } });
    expect(names().filter((name) => name?.startsWith('Orders'))).toEqual(['Orders']);
    await userEvent.setup().type(input(), 'order');
    await waitFor(() => expect(names()).toEqual(['Orders', 'Order 1', 'Order 2']));
    expect(new Set(options().map((option) => option.id)).size).toBe(3);
  });

  it('labels a group by a presentational heading, as the APG grouped listbox does', async () => {
    render(PaletteHost, { props: { commands } });
    await waitFor(() => expect(options().length).toBe(3));
    const heading = document.getElementById(screen.getByRole('group').getAttribute('aria-labelledby')!)!;
    expect(heading.getAttribute('role')).toBe('presentation');
    expect(heading.textContent?.trim()).toBe('Commands');
  });

  it('isolates each title and subtitle in a bdi, so its direction cannot reorder the text around it', async () => {
    const search = vi.fn().mockResolvedValue(answer(result('1', 'orders', { title: '\u05d4\u05d6\u05de\u05e0\u05d4 1', subtitle: 'Paid' })));
    render(PaletteHost, { props: { commands, search } });
    await userEvent.setup().type(input(), 'order');
    await waitFor(() => expect(names()).toContain('\u05d4\u05d6\u05de\u05e0\u05d4 1'));
    const option = options().find((entry) => entry.querySelector('.kit-palette__subtitle'))!;
    expect(option.querySelector('.kit-palette__title > bdi')?.textContent).toBe('\u05d4\u05d6\u05de\u05e0\u05d4 1');
    expect(option.querySelector('.kit-palette__subtitle > bdi')?.textContent).toBe('Paid');
    expect(options().every((entry) => entry.querySelector('.kit-palette__title > bdi'))).toBe(true);
  });

  it('draws a shortcut as kbd elements and names it with aria-keyshortcuts, and a sequence only as keys', async () => {
    render(PaletteHost, { props: { commands } });
    const invoice = options()[1]!;
    expect(invoice.getAttribute('aria-keyshortcuts')).toBe('Control+Shift+I');
    expect([...invoice.querySelectorAll('kbd')].map((key) => key.textContent)).toEqual(['Ctrl', 'Shift', 'I']);
    const sequence = options()[0]!;
    expect(sequence.getAttribute('aria-keyshortcuts')).toBeNull();
    expect(sequence.textContent).toContain('then');
    expect(sequence.querySelector('.kit-palette__keys')!.getAttribute('aria-hidden')).toBeNull();
  });

  it('lists the keys in the footer with the text from the catalog, in English and in Italian', async () => {
    const english = render(PaletteHost, { props: { commands } });
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('.kit-palette__hints')!.textContent).toMatch(/to move.*Enter.*to open.*Esc.*to close/s);
    english.unmount();
    render(PaletteHost, { props: { commands, config: { messages: kitMessagesIt } } });
    expect(screen.getByRole('dialog', { name: 'Cerca' })).toBeTruthy();
    expect(input().getAttribute('placeholder')).toBe('Cerca o esegui un comando');
    expect(screen.getByRole('dialog').querySelector('.kit-palette__hints')!.textContent).toMatch(/per spostarti.*Invio.*per aprire.*Esc.*per chiudere/s);
  });

  it('lets the product replace the empty state', async () => {
    render(PaletteHost, { props: { customEmpty: true } });
    expect(screen.getByTestId('custom-empty').textContent).toBe('Nothing for ');
  });
});
