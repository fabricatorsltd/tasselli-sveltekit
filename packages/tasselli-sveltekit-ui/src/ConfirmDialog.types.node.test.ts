// Node-only (Vitest features the Workers shim lacks). Checked by svelte-check (npm run check), not at run time: every `@ts-expect-error` below is an error TypeScript must
// report, and an unused directive is itself an error (TS2578), so a weaker union fails the check.
import { describe, expect, it } from 'vitest';
import type { ComponentProps } from 'svelte';
import type ConfirmDialog from './ConfirmDialog.svelte';
import type { ConfirmDialogProps } from './confirm.js';

type ComponentConfirmProps = ComponentProps<typeof ConfirmDialog>;

const action = async () => {};
const base = { title: 'Delete?', action };

describe('ConfirmDialog types', () => {
  it('accept shiftSkip without a typed confirmation', () => {
    const plain: ConfirmDialogProps = { ...base, shiftSkip: true };
    const off: ConfirmDialogProps = { ...base, shiftSkip: false };
    const unset: ConfirmDialogProps = { ...base };
    const onComponent: ComponentConfirmProps = { ...base, shiftSkip: true };
    expect([plain, off, unset, onComponent]).toHaveLength(4);
  });

  it('accept a typed confirmation without shiftSkip', () => {
    const typed: ConfirmDialogProps = { ...base, typed: { phrase: 'Acme' } };
    const onComponent: ComponentConfirmProps = { ...base, typed: { phrase: 'Acme', caseSensitive: true } };
    expect([typed, onComponent]).toHaveLength(2);
  });

  it('reject shiftSkip together with a typed confirmation', () => {
    // @ts-expect-error a typed confirmation cannot be skipped
    const on: ConfirmDialogProps = { ...base, typed: { phrase: 'Acme' }, shiftSkip: true };
    // @ts-expect-error not even an explicit false: the prop does not exist on a typed confirmation
    const off: ConfirmDialogProps = { ...base, typed: { phrase: 'Acme' }, shiftSkip: false };
    // @ts-expect-error the same on the component's own props
    const onComponent: ComponentConfirmProps = { ...base, typed: { phrase: 'Acme' }, shiftSkip: true };
    expect([on, off, onComponent]).toHaveLength(3);
  });

  it('require a title and an action', () => {
    // @ts-expect-error no action
    const noAction: ConfirmDialogProps = { title: 'x' };
    // @ts-expect-error no title
    const noTitle: ConfirmDialogProps = { action };
    expect([noAction, noTitle]).toHaveLength(2);
  });
});
