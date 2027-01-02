import { render, screen } from '@testing-library/svelte';
import { resolveUiContext } from '@tasselli/ui-core/context';
import { describe, expect, it } from 'vitest';
import Host from '../test/Host.svelte';
import IconHost from '../test/IconHost.svelte';
import NestedHost from '../test/NestedHost.svelte';
import Probe from '../test/Probe.svelte';

describe('UiProvider', () => {
  it('has English defaults without a provider', () => {
    render(Probe);
    expect(screen.getByTestId('probe').textContent).toBe('Close|Cancel|Something went wrong. Try again.|Something went wrong. Try again.|Something went wrong. Try again.');
  });

  it('overrides copy for every component below it', () => {
    render(Host, { props: { config: { messages: { 'kit.confirm.shift_skip': 'Maiusc salta.' } }, confirm: { title: 'T', label: 'Go', action: () => {}, shiftSkip: true } } });
    expect(screen.getByText('Maiusc salta.')).toBeTruthy();
  });

  it('takes copy from a lookup function, such as a Paraglide message table', () => {
    const lookup = (key: string) => (key === 'kit.confirm.shift_skip' ? 'Via lookup.' : undefined);
    render(Host, { props: { config: { messages: lookup }, confirm: { title: 'T', label: 'Go', action: () => {}, shiftSkip: true } } });
    expect(screen.getByText('Via lookup.')).toBeTruthy();
  });

  it('layers nested providers: the inner one wins per key and per error, the outer one fills the rest', () => {
    render(NestedHost);
    expect(screen.getByTestId('probe').textContent).toBe('inner-close|outer-cancel|outer says A|inner says B|Something went wrong. Try again.');
  });

  it('draws the product icon for every glyph its resolver answers', () => {
    render(IconHost, { props: {} });
    // the dialog's close button and the select's chevron
    expect(document.querySelectorAll('[data-custom-icon]')).toHaveLength(2);
    expect(document.querySelector('svg')).toBeNull();
    // Whatever the product component renders, the kit's wrapper hides it from assistive technology.
    for (const icon of document.querySelectorAll('[data-custom-icon]')) expect(icon.parentElement?.getAttribute('aria-hidden')).toBe('true');
  });

  it('falls back to the neutral drawing for a glyph the resolver does not answer', () => {
    render(IconHost, { props: { only: 'close' } });
    expect(document.querySelectorAll('[data-custom-icon]')).toHaveLength(1);
    expect(document.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  });

  const code = '0af7651916cd43dd8448eb211c80319c';
  const failures = { notice: { kind: 'error' as const, error: { traceId: code } }, feedback: { error: 'It failed.', code } };

  it('shows the error code of a notice and of a ceremony at once by default', () => {
    render(Host, { props: failures });
    expect(screen.getAllByText(code)).toHaveLength(2);
    expect(document.querySelector('details')).toBeNull();
  });

  it('takes the setting of the error code from the provider around it, unless it has its own', () => {
    const outer = resolveUiContext(() => ({ errorCode: 'closed' as const }), undefined);
    expect(resolveUiContext(() => ({ messages: {} }), outer).errorCode).toBe('closed');
    expect(resolveUiContext(() => ({ errorCode: 'shown' as const }), outer).errorCode).toBe('shown');
  });

  it('keeps the error code of both in a closed row when asked, with a name the product can replace', async () => {
    const { rerender } = render(Host, { props: { ...failures, config: { errorCode: 'closed' } } });
    const rows = [...document.querySelectorAll('details')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.open).toBe(false);
      expect(row.querySelector('summary')?.textContent).toBe('Technical details');
      expect(row.querySelector('code')?.textContent).toBe(code);
      expect(row.querySelector('button')).not.toBeNull();
      // The message is not in the row: it is always in view.
      expect(row.querySelector('[role="alert"]')).toBeNull();
    }
    expect(screen.getByText('It failed.').closest('details')).toBeNull();
    await rerender({ config: { errorCode: 'closed', messages: { 'kit.notice.details': 'For support' } } });
    expect(rows[0]!.querySelector('summary')?.textContent).toBe('For support');
    await rerender({ config: { errorCode: 'shown' } });
    expect(document.querySelector('details')).toBeNull();
  });
});
