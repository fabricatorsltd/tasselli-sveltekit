import { render, screen } from '@testing-library/svelte';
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
});
