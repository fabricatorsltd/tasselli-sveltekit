/** @internal Shared by the Kit's own packages, without a promise of stability. */

import { fromOf, nameOf, startsAnywhere, statesOf, transitionsOf, wordOf } from './workflow-definition.js';
import type { WorkflowCategory, WorkflowDefinition } from './workflows.js';

// The places of the diagram: the states in three columns by category, in the order of the administrator, and one line for
// each pair of states that a transition joins. It only shows, so it needs no library and never moves by itself.

export interface DiagramNode {
  key: string;
  name: string;
  category: WorkflowCategory;
  retired: boolean;
  start: boolean;
  x: number;
  y: number;
  lines: string[];
}

export interface DiagramEdge {
  /** Unique among the lines and the short arrows together. */
  id: string;
  /** The key of a state, never empty, or '' for a transition from every state. */
  from: string;
  to: string;
  /** The transitions between the two, by index. */
  transitions: number[];
  d: string;
}

export interface DiagramLayout {
  width: number;
  height: number;
  columns: { category: WorkflowCategory; x: number }[];
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  /** Transitions from every other state: a short arrow into the state instead of a line from each. */
  anywhere: DiagramEdge[];
}

export const nodeWidth = 152;
export const nodeHeight = 44;
const columnGap = 76;
const rowGap = 20;
const margin = 28;
const head = 28;
const lineWidth = 19;
const columnOrder: readonly WorkflowCategory[] = ['to-do', 'in-progress', 'done'];

const isWide = (character: string) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]|\p{Extended_Pictographic}/u.test(character);
const measure = (text: string) => [...text].reduce((sum, character) => sum + (isWide(character) ? 2 : 1), 0);

function cut(text: string, width: number): [string, string] {
  let used = 0;
  let at = 0;
  for (const character of text) {
    used += isWide(character) ? 2 : 1;
    if (used > width) break;
    at += character.length;
  }
  return [text.slice(0, at), text.slice(at)];
}

/** A name on at most two lines, cut with dots: an SVG text does not wrap. The whole name is in the text beside the drawing. */
export function wrapName(name: string, width = lineWidth): string[] {
  const text = name.replaceAll(/\s+/g, ' ').trim();
  if (measure(text) <= width) return [text];
  const [fits] = cut(text, width + 1);
  const space = fits.lastIndexOf(' ');
  const first = space > 0 ? text.slice(0, space) : cut(text, width)[0];
  const rest = text.slice(first.length).trim();
  return [first, measure(rest) <= width ? rest : `${cut(rest, width - 3)[0].trimEnd()}...`];
}

export function layoutWorkflow(definition: WorkflowDefinition, language: string | undefined): DiagramLayout {
  const startKey = wordOf((definition.start as { to?: unknown } | null | undefined)?.to);
  const rows = new Map<WorkflowCategory, number>(columnOrder.map((category) => [category, 0]));
  const columnX = (column: number) => margin + column * (nodeWidth + columnGap);
  const nodes = new Map<string, DiagramNode>();
  for (const state of statesOf(definition)) {
    const key = wordOf(state.key);
    if (!key || nodes.has(key)) continue;
    const category = columnOrder.find((item) => item === state.category) ?? 'to-do';
    const row = rows.get(category)!;
    rows.set(category, row + 1);
    const name = nameOf(state, language);
    nodes.set(key, { key, name, category, retired: state.retired === true, start: key === startKey, x: columnX(columnOrder.indexOf(category)), y: head + margin / 2 + row * (nodeHeight + rowGap), lines: wrapName(name) });
  }

  const edges = new Map<string, DiagramEdge>();
  const anywhere = new Map<string, DiagramEdge>();
  const join = (into: Map<string, DiagramEdge>, from: string, to: string, index: number, d: () => string) => {
    // A draft can hold any text as a key.
    const id = JSON.stringify([from, to]);
    const known = into.get(id);
    if (known) known.transitions.push(index);
    else into.set(id, { id, from, to, transitions: [index], d: d() });
  };
  transitionsOf(definition).forEach((transition, index) => {
    const to = nodes.get(wordOf(transition.to));
    if (!to) return;
    if (startsAnywhere(transition)) return join(anywhere, '', to.key, index, () => `M ${to.x + 22} ${to.y - 14} L ${to.x + 22} ${to.y - 2}`);
    for (const key of new Set(fromOf(transition))) {
      const from = nodes.get(key);
      if (from && from !== to) join(edges, key, to.key, index, () => curve(from, to));
    }
  });
  const tallest = Math.max(1, ...rows.values());
  return {
    width: columnX(2) + nodeWidth + margin,
    height: head + margin + tallest * (nodeHeight + rowGap),
    columns: columnOrder.map((category, column) => ({ category, x: columnX(column) })),
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    anywhere: [...anywhere.values()],
  };
}

// A move forward enters on the left, a little above the middle; one back enters on the right, a little below, so the two
// lines between a pair stay apart. Within a column the line goes around on one side: down on the right, up on the left.
function curve(from: DiagramNode, to: DiagramNode): string {
  const up = nodeHeight / 2 - 7;
  const down = nodeHeight / 2 + 7;
  if (from.x === to.x) {
    const forward = to.y > from.y;
    const side = forward ? from.x + nodeWidth : from.x;
    const bend = Math.min(columnGap / 2 - 4, 14 + Math.abs(to.y - from.y) / 24) * (forward ? 1 : -1);
    // Near the corners, clear of the lines between columns.
    const leaves = from.y + nodeHeight - 7;
    const enters = to.y + 7;
    return `M ${side} ${leaves} C ${side + bend} ${leaves}, ${side + bend} ${enters}, ${side + (forward ? 2 : -2)} ${enters}`;
  }
  const forward = to.x > from.x;
  const at = forward ? up : down;
  const start = forward ? from.x + nodeWidth : from.x;
  const end = forward ? to.x - 2 : to.x + nodeWidth + 2;
  const bend = (columnGap / 2) * (forward ? 1 : -1);
  return `M ${start} ${from.y + at} C ${start + bend} ${from.y + at}, ${end - bend} ${to.y + at}, ${end} ${to.y + at}`;
}
