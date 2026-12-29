import { render, screen } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import Probe from '../test/Probe.svelte';

// Two copies of the package in one page find each other's provider under this symbol.
it('reads the provider under its symbol', () => {
  const context = new Map([[Symbol.for('fabricatorsltd.tasselli-sveltekit-ui'), { t: (key: string) => key, errorMessage: () => 'said' }]]);
  render(Probe, { context });
  expect(screen.getByTestId('probe').textContent).toBe('kit.dialog.close|kit.confirm.cancel|said|said|said');
});
