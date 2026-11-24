import type { Component } from 'svelte';
import type { DataTableProps } from './props.js';

export type { DataColumn, DataTableProps } from './props.js';

/** A table of `Row`s: `rows`, `key` and the `cell` snippet share the row type. */
declare const DataTable: <Row>(...args: Parameters<Component<DataTableProps<Row>>>) => ReturnType<Component<DataTableProps<Row>>>;
type DataTable<Row> = ReturnType<typeof DataTable<Row>>;
export default DataTable;
