<script lang="ts">
  import './theme.css';
  import { untrack } from 'svelte';
  import { getUiContext } from './context.js';
  import type { KitMessageKey } from './messages.js';
  import { fromOf, nameOf, startsAnywhere, statesOf, transitionsOf, wordOf } from '@tasselli/ui-core/workflow-definition';
  import { layoutWorkflow, nodeHeight, nodeWidth } from '@tasselli/ui-core/workflow-diagram';
  import type { WorkflowCategory, WorkflowDefinition } from './workflows.js';

  // The drawing of a definition: it only shows. A screen reader gets the same as a list, each state with where it leads;
  // `list` puts that list on the screen too. Not exported.
  interface Props {
    definition: WorkflowDefinition;
    locale: string | undefined;
    label: string;
    /** What is being edited stands out. */
    transition?: number | undefined;
    active?: string | undefined;
    list?: boolean;
  }
  let { definition, locale, label, transition, active: given, list = false }: Props = $props();

  const ui = getUiContext();
  const id = $props.id();
  // A state whose key is still empty has no place in the drawing.
  const active = $derived(given || undefined);
  const layout = $derived(layoutWorkflow(definition, locale));
  const names: Readonly<Record<WorkflowCategory, KitMessageKey>> = { 'to-do': 'kit.workflows.category_to_do', 'in-progress': 'kit.workflows.category_in_progress', done: 'kit.workflows.category_done' };
  const isActive = (edge: { from: string; to: string; transitions: number[] }) => (transition !== undefined && edge.transitions.includes(transition)) || (active !== undefined && (edge.from === active || edge.to === active));
  // The lines that stand out come last, over the others.
  const edges = $derived([...layout.edges, ...layout.anywhere].sort((one, other) => Number(isActive(one)) - Number(isActive(other))));

  // What is opened in the lists comes into view here, in the box alone: the page does not move.
  let box = $state<HTMLElement>();
  $effect(() => {
    const target = active ?? (transition === undefined ? undefined : untrack(() => wordOf(transitionsOf(definition)[transition!]?.to)));
    const node = untrack(() => layout.nodes.find((item) => item.key === target));
    if (!box || !node) return;
    if (node.y < box.scrollTop || node.y + nodeHeight > box.scrollTop + box.clientHeight) box.scrollTop = node.y - (box.clientHeight - nodeHeight) / 2;
    if (node.x < box.scrollLeft || node.x + nodeWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = node.x - (box.clientWidth - nodeWidth) / 2;
  });

  const outline = $derived.by(() => {
    const transitions = transitionsOf(definition);
    const stateNames = new Map(statesOf(definition).map((item) => [wordOf(item.key), nameOf(item, locale)]));
    return layout.nodes.map((node) => ({
      node,
      moves: transitions.filter((item) => (startsAnywhere(item) ? item.to !== node.key : fromOf(item).includes(node.key))).map((item) => ui.t('kit.workflows.outline_move', { name: nameOf(item, locale), to: stateNames.get(wordOf(item.to)) ?? '?' })),
    }));
  });
</script>

<figure class="kit-flow-diagram">
  <!-- The drawing scrolls in its own box, also from the keyboard; the page around it never gets wider. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div bind:this={box} class="kit-flow-diagram__box" role="group" aria-label={label} tabindex="0">
    <svg viewBox="0 0 {layout.width} {layout.height}" width={layout.width} height={layout.height} aria-hidden="true" focusable="false">
      <defs>
        <marker id="{id}-tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M 0 0 L 8 4 L 0 8 z" class="kit-flow-diagram__tip" /></marker>
        <marker id="{id}-tip-active" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M 0 0 L 8 4 L 0 8 z" class="kit-flow-diagram__tip--active" /></marker>
      </defs>
      {#each layout.columns as column (column.category)}<text class="kit-flow-diagram__column" x={column.x} y="20">{ui.t(names[column.category])}</text>{/each}
      {#each edges as edge (edge.id)}
        <path d={edge.d} class={['kit-flow-diagram__edge', isActive(edge) && 'kit-flow-diagram__edge--active']} marker-end="url(#{id}-tip{isActive(edge) ? '-active' : ''})" />
      {/each}
      {#each layout.nodes as node (node.key)}
        <g class={['kit-flow-diagram__node', node.start && 'kit-flow-diagram__node--start', node.retired && 'kit-flow-diagram__node--retired', node.key === active && 'kit-flow-diagram__node--active']}>
          <title>{node.name}</title>
          <rect x={node.x} y={node.y} width={nodeWidth} height={nodeHeight} rx="6" />
          {#each node.lines as line, index (index)}<text x={node.x + nodeWidth / 2} y={node.y + nodeHeight / 2 + (index - (node.lines.length - 1) / 2) * 15} text-anchor="middle" dominant-baseline="central">{line}</text>{/each}
        </g>
      {/each}
    </svg>
  </div>
  <ul aria-label={label} class={list ? 'kit-flow-diagram__outline' : 'kit-flow-diagram__outline kit-flow-diagram__outline--hidden'}>
    {#each outline as { node, moves } (node.key)}
      <li>
        <strong><bdi>{node.name}</bdi></strong> ({ui.t(names[node.category])}{node.start ? `, ${ui.t('kit.workflows.is_start')}` : ''}{node.retired ? `, ${ui.t('kit.workflows.is_retired')}` : ''}){moves.length > 0 ? `: ${moves.join('; ')}` : `: ${ui.t('kit.workflows.outline_end')}`}
      </li>
    {/each}
  </ul>
</figure>

<style>
  .kit-flow-diagram {
    position: relative;
    min-width: 0;
    margin: 0;
  }
  .kit-flow-diagram__box {
    max-height: 70vh;
    overflow: auto;
    border: var(--kit-border-width) solid var(--kit-color-border);
    border-radius: var(--kit-radius);
    background: var(--kit-color-surface-subtle);
  }
  .kit-flow-diagram__box:focus-visible {
    outline: var(--kit-focus-width) solid var(--kit-color-focus);
    outline-offset: var(--kit-focus-offset);
  }
  svg {
    display: block;
    font-family: var(--kit-font-family);
    font-size: 13px;
  }
  text {
    fill: var(--kit-color-text);
  }
  .kit-flow-diagram__column {
    fill: var(--kit-color-text-muted);
    font-weight: var(--kit-font-weight-strong);
  }
  .kit-flow-diagram__edge {
    fill: none;
    stroke: var(--kit-color-border-control);
    stroke-width: 1.25;
  }
  .kit-flow-diagram__edge--active {
    stroke: var(--kit-color-accent);
    stroke-width: 2.25;
  }
  .kit-flow-diagram__tip {
    fill: var(--kit-color-border-control);
  }
  .kit-flow-diagram__tip--active {
    fill: var(--kit-color-accent);
  }
  .kit-flow-diagram__node rect {
    fill: var(--kit-color-surface);
    stroke: var(--kit-color-border-control);
    stroke-width: 1.25;
  }
  .kit-flow-diagram__node--start rect {
    stroke: var(--kit-color-text);
    stroke-width: 2.5;
  }
  .kit-flow-diagram__node--retired rect {
    stroke-dasharray: 4 3;
  }
  .kit-flow-diagram__node--retired text {
    fill: var(--kit-color-text-muted);
  }
  .kit-flow-diagram__node--active rect {
    stroke: var(--kit-color-accent);
    stroke-width: 2.5;
  }
  .kit-flow-diagram__outline {
    display: flex;
    flex-direction: column;
    gap: var(--kit-space-1);
    margin: var(--kit-space-3) 0 0;
    padding: 0;
    list-style: none;
    overflow-wrap: anywhere;
  }
  .kit-flow-diagram__outline--hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    margin: -1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  @media (forced-colors: active) {
    .kit-flow-diagram__node rect {
      fill: Canvas;
      stroke: CanvasText;
    }
    .kit-flow-diagram__edge {
      stroke: CanvasText;
    }
    .kit-flow-diagram__edge--active,
    .kit-flow-diagram__node--active rect {
      stroke: Highlight;
    }
    text {
      fill: CanvasText;
    }
  }
</style>
