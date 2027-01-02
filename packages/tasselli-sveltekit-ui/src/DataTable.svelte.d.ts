import type { ComponentConstructorOptions, ComponentInternals, SvelteComponent } from 'svelte';
import type { DataTableProps } from './props.js';

export type { DataColumn, DataRowProps, DataTableProps } from './props.js';

// The shape svelte-package emits for a generic component: a constructor and a call signature, both generic in `Row`,
// so svelte-check infers `Row` from `rows` and types `key` and the `cell` snippet with it.
interface $$IsomorphicComponent {
  new <Row>(options: ComponentConstructorOptions<DataTableProps<Row>>): SvelteComponent<DataTableProps<Row>, Record<string, never>, Record<string, never>> & { $$bindings?: '' };
  <Row>(internals: ComponentInternals, props: DataTableProps<Row> & { $$events?: Record<string, never> }): { $set?: any; $on?: any };
  z_$$bindings?: '';
}

/** A table of `Row`s: `rows`, `key` and the `cell` snippet share the row type, inferred from `rows`. */
declare const DataTable: $$IsomorphicComponent;
type DataTable<Row> = InstanceType<typeof DataTable<Row>>;
export default DataTable;
