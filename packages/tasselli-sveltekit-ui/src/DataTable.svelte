<script lang="ts" generics="Row">
  import './theme.css';
  import { getUiContext } from './context.js';
  import type { DataTableProps } from './props.js';

  // A list as a grid with ARIA table roles: columns share one template, rows stack when the table's own container is
  // narrow, and the cell content is the product's (the `cell` snippet).
  let { columns, rows, key, rowProps, template, label, labelledby, loading = false, cell, empty, class: className }: DataTableProps<Row> = $props();

  const ui = getUiContext();
  let root = $state<HTMLElement>();

  // A Content-Security-Policy that refuses style attributes drops the template the server wrote: it is set again from
  // the script, which such a policy lets through. Equal columns need no template and write no style.
  $effect(() => {
    if (!root || template === undefined) return;
    root.style.setProperty('--kit-table-columns', template);
    root.style.setProperty('--kit-table-flow', 'row');
  });
  const idle = $derived(!loading && rows.length > 0);
</script>

<div bind:this={root} class={['kit-table', className]} style:--kit-table-columns={template} style:--kit-table-flow={template === undefined ? undefined : 'row'}>
  <div class="kit-table__grid" role="table" aria-label={label} aria-labelledby={labelledby} aria-busy={loading || undefined} aria-rowcount={rows.length + 1}>
    <div class="kit-table__row kit-table__row--head" role="row">
      {#each columns as column (column.id)}
        <span class={['kit-table__cell', column.align === 'end' && 'kit-table__cell--end']} role="columnheader">
          {column.header}{#if !column.header && column.srHeader}<span class="kit-table__sr">{column.srHeader}</span>{/if}
        </span>
      {/each}
    </div>
    {#each rows as row (key(row))}
      {@const { class: rowClass, ...marks } = rowProps?.(row) ?? {}}
      <div {...marks} class={['kit-table__row', rowClass]} role="row">
        {#each columns as column (column.id)}
          <div class={['kit-table__cell', `kit-table__cell--${column.mobile ?? 'inline'}`, column.align === 'end' && 'kit-table__cell--end']} role={column.rowHeader ? 'rowheader' : 'cell'}>
            {#if column.mobile !== 'line' && column.header}<span class="kit-table__label" aria-hidden="true">{column.header}</span>{/if}
            {@render cell(row, column)}
          </div>
        {/each}
      </div>
    {/each}
  </div>
  <!-- One status region for the table's life: loading and empty are announced as changes of its text. -->
  <div class={['kit-table__state', idle && 'kit-table__state--idle']} role="status">
    {#if loading}{ui.t('kit.table.loading')}{:else if rows.length === 0}{#if empty}{@render empty()}{:else}{ui.t('kit.table.empty')}{/if}{/if}
  </div>
</div>

<style>
  .kit-table {
    /* No template: equal columns, also inside the cell of a table that has one. */
    --kit-table-columns: none;
    --kit-table-flow: column;
    container-type: inline-size;
    font-family: var(--kit-font-family);
    font-size: var(--kit-font-size);
    line-height: var(--kit-line-height);
    color: var(--kit-color-text);
  }
  .kit-table__grid {
    display: block;
    border-block-end: var(--kit-border-width) solid var(--kit-color-border);
  }
  .kit-table__row {
    display: grid;
    grid-template-columns: var(--kit-table-columns);
    grid-auto-columns: minmax(0, 1fr);
    /* Cells past the tracks of a template go on a new line. */
    grid-auto-flow: var(--kit-table-flow);
    border-block-start: var(--kit-border-width) solid var(--kit-color-border);
  }
  .kit-table__row--head {
    border-block-start: 0;
    border-block-end: var(--kit-border-width) solid var(--kit-color-border-control);
    color: var(--kit-color-text-muted);
    font-size: var(--kit-font-size-small);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-table__cell {
    min-width: 0;
    padding: var(--kit-space-2) var(--kit-space-3);
    overflow-wrap: anywhere;
  }
  .kit-table__cell--end {
    text-align: end;
  }
  .kit-table__sr {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .kit-table__state {
    margin: 0;
    padding: var(--kit-space-4) var(--kit-space-3);
    color: var(--kit-color-text-muted);
    text-align: center;
  }
  .kit-table__state--idle {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .kit-table__label {
    display: none;
  }
  /* A narrow table drops its header row (the cells keep their roles) and stacks each row. */
  @container (max-width: 34rem) {
    .kit-table__row--head {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
    .kit-table__row {
      display: flex;
      flex-wrap: wrap;
      padding-block: var(--kit-space-2);
    }
    .kit-table__cell--inline {
      flex: 0 1 auto;
    }
    .kit-table__label {
      display: inline;
      margin-inline-end: var(--kit-space-1);
      color: var(--kit-color-text-muted);
      font-size: var(--kit-font-size-small);
      font-weight: var(--kit-font-weight-strong);
    }
    .kit-table__cell--line {
      flex: 1 1 100%;
    }
  }
  @media (forced-colors: active) {
    .kit-table__row {
      border-block-start-color: CanvasText;
    }
  }
</style>
