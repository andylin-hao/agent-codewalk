import type { GraphEdge, GraphNode, StepGraph, StepSummary } from "./types.js";

/**
 * The widest gutter the sidebar can spare. Beyond this, deeper lanes are clamped onto
 * the last one: a slightly ambiguous edge is better than a graph pushed off screen.
 */
const MAX_LANES = 8;

/**
 * Lays the steps out as a vertical rail: one step per row, dependencies as lanes.
 *
 * @param steps The visible steps in execution-flow order.
 * @param childCounts How many steps detail each one, for the badge on a closed parent.
 * @returns Nodes in flow order with their lane assigned, the lane count, and the edges.
 */
export function buildGraph(
  steps: readonly StepSummary[],
  childCounts: ReadonlyMap<string, number> = new Map(),
): StepGraph {
  const known = new Set(steps.map((step) => step.id));

  const lastNeeded = new Map<string, number>(steps.map((step, row) => [step.id, row]));
  steps.forEach((step, row) => {
    for (const id of step.flowAfter) {
      if (known.has(id)) {
        lastNeeded.set(id, Math.max(lastNeeded.get(id) ?? row, row));
      }
    }
  });

  const occupied: (string | undefined)[] = [];
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  steps.forEach((step, row) => {
    for (const [index, holder] of occupied.entries()) {
      if (holder !== undefined && (lastNeeded.get(holder) ?? row) <= row) {
        occupied[index] = undefined;
      }
    }
    const free = occupied.indexOf(undefined);
    const lane = free === -1 ? occupied.length : free;
    occupied[lane] = step.id;

    nodes.push({
      id: step.id,
      position: step.position,
      title: step.title,
      ...(step.path === undefined ? {} : { path: step.path }),
      ...(step.role === undefined ? {} : { role: step.role }),
      conceptual: step.conceptual,
      changeKind: step.changeKind,
      active: step.active,
      depth: step.depth,
      hasChildren: step.hasChildren,
      expanded: step.expanded,
      childCount: childCounts.get(step.id) ?? 0,
      lane: Math.min(lane, MAX_LANES - 1),
      row,
      messageCount: step.messageCount,
      reviewState: step.reviewState,
      ...(step.updateStatus === undefined ? {} : { updateStatus: step.updateStatus }),
    });
    for (const id of step.flowAfter) {
      if (known.has(id)) {
        edges.push({ from: id, to: step.id });
      }
    }
  });

  const laneCount = nodes.reduce((widest, node) => Math.max(widest, node.lane + 1), 0);
  return { nodes, laneCount, edges };
}

/** The empty graph, for a view state with no active walkthrough. */
export const EMPTY_GRAPH: StepGraph = { nodes: [], laneCount: 0, edges: [] };
