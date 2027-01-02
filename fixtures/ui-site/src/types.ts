// What a product's editor sees from the package's .svelte.d.ts files; checked by svelte-check, never run. An unused
// `@ts-expect-error` is an error, so the directive must keep catching the mistake.
import type { ComponentProps } from 'svelte';
import type Button from '@tasselli/sveltekit-ui/Button.svelte';
import type { ButtonProps } from '@tasselli/sveltekit-ui/Button.svelte';
import type ChangePassword from '@tasselli/sveltekit-ui/ChangePassword.svelte';
import type ConfirmDialog from '@tasselli/sveltekit-ui/ConfirmDialog.svelte';
import type { CopyValueProps } from '@tasselli/sveltekit-ui/CopyValue.svelte';
import type { DataRowProps, DataTableProps } from '@tasselli/sveltekit-ui/DataTable.svelte';
import type Icon from '@tasselli/sveltekit-ui/Icon.svelte';

type Props = ComponentProps<typeof ConfirmDialog>;
const action = async () => {};

export const skippable: Props = { title: 'Delete?', action, shiftSkip: true };
export const typed: Props = { title: 'Delete?', action, typed: { phrase: 'acme' } };
// @ts-expect-error a typed confirmation cannot be skipped
export const both: Props = { title: 'Delete?', action, typed: { phrase: 'acme' }, shiftSkip: true };

export const primary: ComponentProps<typeof Button> = { tone: 'primary', type: 'submit', children: (() => {}) as unknown as ButtonProps['children'] };
// @ts-expect-error a tone the Kit does not have
export const loud: ButtonProps = { tone: 'loud', children: (() => {}) as unknown as ButtonProps['children'] };

export const warning: ComponentProps<typeof Icon> = { name: 'warning', label: 'Late' };
// @ts-expect-error a glyph the Kit does not draw
export const unknown: ComponentProps<typeof Icon> = { name: 'rocket' };

export const changePassword: ComponentProps<typeof ChangePassword> = { headingLevel: 1, onChanged: (result) => void (result.restrictionLifted satisfies boolean) };

type Person = { id: string; name: string };
type TableProps = DataTableProps<Person>;
const table = { columns: [], rows: [] as Person[], key: (row: Person) => row.id, cell: (() => {}) as unknown as TableProps['cell'] };
export const labelled: TableProps = { ...table, label: 'People' };
export const marked: TableProps = { ...table, label: 'People', rowProps: (row) => (row.id === '1' ? { class: 'late', 'aria-current': 'true', 'data-state': 'late' } : undefined) };
// @ts-expect-error the role of a row stays
export const roled: DataRowProps = { role: 'presentation' };
export const headed: TableProps = { ...table, labelledby: 'people-heading' };
// @ts-expect-error a table needs a name: label or labelledby
export const unnamed: TableProps = table;

export const copied: CopyValueProps = { name: 'the key', value: 'JBSW', download: { filename: 'key.txt', content: () => 'JBSW' } };
// @ts-expect-error the buttons need a name for the value
export const nameless: CopyValueProps = { value: 'JBSW' };
