import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DataTable from './DataTable.svelte';
import Notice from './Notice.svelte';
import Host from '../test/Host.svelte';
import type { DataColumn } from './props.js';
import { createToaster } from './toast.js';

type Row = { id: string; name: string; role: string };
const rows: Row[] = [
  { id: '1', name: 'Ada', role: 'Admin' },
  { id: '2', name: 'Grace', role: 'Member' },
];
const columns: DataColumn[] = [
  { id: 'name', header: 'Name', rowHeader: true },
  { id: 'role', header: 'Role' },
  { id: 'actions', header: '', srHeader: 'Actions', align: 'end', mobile: 'line' },
];
const cell = createRawSnippet<[Row, DataColumn]>((row, column) => ({
  render: () => `<span>${column().id === 'actions' ? '' : String(row()[column().id as 'name' | 'role'])}</span>`,
}));

describe('DataTable', () => {
  it('uses table, row, columnheader, rowheader and cell roles and names the table', () => {
    render(DataTable<Row>, { props: { columns, rows, key: (row: Row) => row.id, cell, label: 'People' } });
    const table = screen.getByRole('table', { name: 'People' });
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent?.trim())).toEqual(['Name', 'Role', 'Actions']);
    // The column title shown before a stacked cell is hidden from assistive technology: the name is the content.
    expect(within(table).getByRole('rowheader', { name: 'Ada' })).toBeTruthy();
    expect(within(table).getByRole('rowheader', { name: 'Grace' })).toBeTruthy();
    expect(within(table).getAllByRole('rowheader')[0]!.querySelector('.kit-table__label')?.getAttribute('aria-hidden')).toBe('true');
    expect(within(table).getAllByRole('cell').length).toBe(4);
  });

  it('gives an empty header a screen-reader name', () => {
    render(DataTable<Row>, { props: { columns, rows, key: (row: Row) => row.id, cell, label: 'People' } });
    expect(screen.getByText('Actions').className).toContain('kit-table__sr');
  });

  it('points the table at a visible heading with labelledby', () => {
    const heading = document.createElement('h2');
    heading.id = 'people-heading';
    heading.textContent = 'All people';
    document.body.append(heading);
    render(DataTable<Row>, { props: { columns, rows, key: (row: Row) => row.id, cell, labelledby: 'people-heading' } });
    expect(screen.getByRole('table', { name: 'All people' })).toBeTruthy();
    heading.remove();
  });

  it('writes the product template on the table, and no style at all for equal columns', async () => {
    const table = { columns, rows, key: (row: Row) => row.id, cell, label: 'People' };
    const { container, rerender } = render(DataTable<Row>, { props: table });
    const root = container.querySelector('.kit-table') as HTMLElement;
    expect(root.getAttribute('style')).toBeNull();
    await rerender({ ...table, template: '2fr 1fr auto' });
    expect(root.style.getPropertyValue('--kit-table-columns')).toBe('2fr 1fr auto');
    await rerender({ ...table, template: '1fr auto' });
    expect(root.style.getPropertyValue('--kit-table-columns')).toBe('1fr auto');
    await rerender({ ...table, template: undefined });
    expect(root.style.getPropertyValue('--kit-table-columns')).toBe('');
  });

  it('says so when it is empty and lets the product replace the message', () => {
    const first = render(DataTable<Row>, { props: { columns, rows: [], key: (row: Row) => row.id, cell, label: 'People' } });
    expect(screen.getByText('Nothing to show.')).toBeTruthy();
    first.unmount();
    const empty = createRawSnippet(() => ({ render: () => '<p>No people yet.</p>' }));
    render(DataTable<Row>, { props: { columns, rows: [], key: (row: Row) => row.id, cell, label: 'People', empty } });
    expect(screen.getByText('No people yet.')).toBeTruthy();
    expect(screen.queryByText('Nothing to show.')).toBeNull();
  });

  it('marks itself busy and announces loading politely', () => {
    render(DataTable<Row>, { props: { columns, rows: [], key: (row: Row) => row.id, cell, label: 'People', loading: true } });
    expect(screen.getByRole('table').getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Loading');
    expect(screen.queryByText('Nothing to show.')).toBeNull();
  });

  it('marks the rows the product names and leaves the others as they are', () => {
    const rowProps = (row: Row) => (row.id === '2' ? { class: 'late', 'aria-current': 'true' as const, 'data-state': 'late' } : undefined);
    render(DataTable<Row>, { props: { columns, rows, key: (row: Row) => row.id, cell, label: 'People', rowProps } });
    const [head, ada, grace] = screen.getAllByRole('row');
    for (const row of [head!, ada!]) {
      expect(row.getAttribute('aria-current')).toBeNull();
      expect(row.classList.contains('late')).toBe(false);
    }
    expect(grace!.getAttribute('aria-current')).toBe('true');
    expect(grace!.dataset.state).toBe('late');
    expect(grace!.classList.contains('kit-table__row')).toBe(true);
    expect(grace!.classList.contains('late')).toBe(true);
  });

  it('accepts a class on its root', () => {
    const { container } = render(DataTable<Row>, { props: { columns, rows, key: (row: Row) => row.id, cell, label: 'People', class: 'mine' } });
    expect(container.querySelector('.kit-table')?.classList.contains('mine')).toBe(true);
  });
});

describe('Notice', () => {
  const words = (element: Element | null | undefined) => element?.textContent?.replace(/\s+/g, ' ').trim();

  it.each([
    ['info', 'status'],
    ['success', 'status'],
    ['warning', 'status'],
    ['error', 'alert'],
  ] as const)('is a %s notice with the %s role and says its kind to assistive technology', (kind, role) => {
    render(Notice, { props: { kind, text: 'Hello' } });
    const notice = screen.getByRole(role);
    expect(notice.textContent).toContain('Hello');
    expect(notice.querySelector('.kit-notice__kind')?.textContent).toBe(`${{ info: 'Information', success: 'Success', warning: 'Warning', error: 'Error' }[kind]}: `);
  });

  it('is an info notice by default and accepts a class', () => {
    render(Notice, { props: { text: 'x', class: 'mine' } });
    const notice = screen.getByRole('status').closest('[data-notice]')!;
    expect(notice.classList.contains('kit-notice--info')).toBe(true);
    expect(notice.classList.contains('mine')).toBe(true);
  });

  it('renders children and actions instead of text', () => {
    const children = createRawSnippet(() => ({ render: () => '<b>Rich</b>' }));
    const actions = createRawSnippet(() => ({ render: () => '<button type="button">Retry</button>' }));
    render(Notice, { props: { kind: 'error', children, actions } });
    expect(screen.getByText('Rich')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(words(screen.getByRole('alert'))).toBe('Error: Rich');
  });

  it('keeps the same region mounted without a message, and shows nothing until one arrives', async () => {
    const actions = createRawSnippet(() => ({ render: () => '<button type="button">Undo</button>' }));
    const { rerender } = render(Notice, { props: { kind: 'success', text: '', actions } });
    const region = screen.getByRole('status');
    const notice = region.closest('[data-notice]')!;
    expect(words(region)).toBe('');
    expect(notice.classList.contains('kit-notice--empty')).toBe(true);
    expect(notice.querySelector('svg')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    await rerender({ text: 'Saved.' });
    expect(screen.getByRole('status')).toBe(region);
    expect(words(region)).toBe('Success: Saved.');
    expect(notice.classList.contains('kit-notice--empty')).toBe(false);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy();
  });

  it('has no live region role with `live` off, and still says its kind', () => {
    render(Notice, { props: { kind: 'error', text: 'Billing is closed.', live: false } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(words(document.querySelector('[data-notice]'))).toBe('Error: Billing is closed.');
  });

  it('shows an error through the product callback, with its trace id as the copyable code', () => {
    const error = Object.assign(new Error('x'), { code: 'Orders.Locked', traceId: 'trace-123' });
    render(Host, { props: { config: { errorMessage: (value) => ((value as { code?: string }).code === 'Orders.Locked' ? 'The order is locked.' : undefined) } } });
    render(Notice, { props: { kind: 'error', error } });
    expect(screen.getByRole('alert').textContent).not.toContain('trace-123');
    expect(screen.getByText('trace-123')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy error code trace-123' })).toBeTruthy();
  });

  it('shows the generic message for an error the product does not know, never the raw message', () => {
    render(Notice, { props: { kind: 'error', error: new Error('SQLSTATE 23503') } });
    expect(screen.getByRole('alert').textContent).toContain('Something went wrong. Try again.');
    expect(screen.getByRole('alert').textContent).not.toContain('SQLSTATE');
  });

  it('shows the Kit words for an access refusal and an ended session, as the ceremonies do', () => {
    const { unmount } = render(Notice, { props: { kind: 'error', error: { code: 'Authentication.MfaLoginRequired' } } });
    expect(screen.getByRole('alert').textContent).toContain('A second factor is required here. Sign in again and use it.');
    unmount();
    const second = render(Notice, { props: { kind: 'error', error: { code: 'Bff.SessionExpired' } } });
    expect(screen.getByRole('alert').textContent).toContain('Your session ended. Sign in again.');
    second.unmount();
    render(Notice, { props: { kind: 'error', error: { code: 'Bff.SignInRequired' } } });
    expect(screen.getByRole('alert').textContent).toContain('Sign in to continue.');
  });

  describe('the copy button', () => {
    afterEach(() => vi.restoreAllMocks());

    it('copies the code and says so politely', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      render(Notice, { props: { kind: 'error', text: 'Failed', code: 'abc' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Copy error code abc' }));
      expect(writeText).toHaveBeenCalledWith('abc');
      await waitFor(() => expect(within(screen.getByRole('status')).getByText('Copied')).toBeTruthy());
    });

    it('selects the code and says copying failed when the clipboard is refused', async () => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
      render(Notice, { props: { kind: 'error', text: 'Failed', code: 'abc' } });
      await fireEvent.click(screen.getByRole('button', { name: 'Copy error code abc' }));
      await waitFor(() => expect(screen.getByText('Copy failed. Select the code and copy it by hand.')).toBeTruthy());
    });
  });
});

describe('Toast', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const show = (toaster = createToaster()) => {
    render(Host, { props: { toast: true, config: { toaster } } });
    return toaster;
  };

  it('keeps both live regions in the page before any message, so the first message is announced', () => {
    show();
    expect(screen.getByRole('status').textContent).toBe('');
    expect(screen.getByRole('alert').textContent).toBe('');
    expect(screen.getByRole('region', { name: 'Messages' })).toBeTruthy();
  });

  it('shows a status message in the polite region and an alert in the assertive one', async () => {
    const toaster = show();
    toaster.show('Saved');
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('Saved'));
    expect(screen.getByRole('alert').textContent).toBe('');
    toaster.show('Failed', { kind: 'alert' });
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Failed'));
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('closes itself after its duration', async () => {
    const toaster = show();
    toaster.show('Saved', { duration: 1000 });
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('Saved'));
    vi.advanceTimersByTime(1001);
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
  });

  it('stays while the duration is 0 until it is dismissed', async () => {
    const toaster = show();
    toaster.show('Sticky', { duration: 0 });
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('Sticky'));
    vi.advanceTimersByTime(60_000);
    expect(screen.getByRole('status').textContent).toContain('Sticky');
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
  });

  it('pauses its deadline while the pointer is over it', async () => {
    const toaster = show();
    toaster.show('Saved', { duration: 1000 });
    const group = screen.getByRole('region', { name: 'Messages' });
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toContain('Saved'));
    await fireEvent.mouseEnter(group);
    vi.advanceTimersByTime(5000);
    expect(screen.getByRole('status').textContent).toContain('Saved');
    await fireEvent.mouseLeave(group);
    vi.advanceTimersByTime(1001);
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
  });

  it('closes on Escape from inside it and gives focus back to where it came from', async () => {
    const toaster = show();
    const before = document.createElement('button');
    document.body.append(before);
    before.focus();
    toaster.show('Undo?', { duration: 0, action: { label: 'Undo', run: vi.fn() } });
    const undo = await screen.findByRole('button', { name: 'Undo' });
    undo.focus();
    await fireEvent.focusIn(undo, { relatedTarget: before });
    await fireEvent.keyDown(undo, { key: 'Escape' });
    await vi.waitFor(() => expect(screen.getByRole('status').textContent).toBe(''));
    expect(document.activeElement).toBe(before);
    before.remove();
  });

  it('runs the action and does not run it while it is pending', async () => {
    const toaster = show();
    const run = vi.fn();
    toaster.show('Deleted', { duration: 0, action: { label: 'Undo', run } });
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(run).toHaveBeenCalledTimes(1);
    toaster.show('Deleting', { duration: 0, action: { label: 'Undo', run, pending: true } });
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Undo' }).getAttribute('aria-disabled')).toBe('true'));
    const pending = screen.getByRole('button', { name: 'Undo' });
    await fireEvent.click(pending);
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
  });

  it('announces an identical text again', async () => {
    const toaster = show();
    toaster.show('Saved', { duration: 0 });
    const first = await screen.findByText('Saved');
    toaster.show('Saved', { duration: 0 });
    await vi.waitFor(() => expect(screen.getByText('Saved')).not.toBe(first));
  });

  it('renders nothing but the empty regions without a toaster', () => {
    render(Host, { props: { toast: true } });
    expect(screen.getByRole('status').textContent).toBe('');
  });
});
