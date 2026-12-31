/** Left-to-right layout of a dependency graph. */
import dagre from "dagre";

export interface GraphItem {
  id: string;
  dependsOn: readonly string[];
}

export const NODE_WIDTH = 210;
export const NODE_HEIGHT = 74;

export interface GraphLayout {
  positions: Map<string, { x: number; y: number }>;
  /** Edges run from a dependency to what needs it. Dependencies outside the graph are left out. */
  edges: { id: string; source: string; target: string }[];
}

export function layoutGraph(items: readonly GraphItem[]): GraphLayout {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: "LR", ranksep: 70, nodesep: 22 });
  graph.setDefaultEdgeLabel(() => ({}));
  const known = new Set(items.map((item) => item.id));
  for (const { id } of items) graph.setNode(id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  const edges = items.flatMap((item) =>
    [...new Set(item.dependsOn)]
      .filter((source) => known.has(source) && source !== item.id)
      .map((source) => ({ id: `${source}>${item.id}`, source, target: item.id })),
  );
  for (const { source, target } of edges) graph.setEdge(source, target);
  dagre.layout(graph);
  const positions = new Map(
    items.map(({ id }) => {
      // dagre gives centres; React Flow places by the top-left corner.
      const { x, y } = graph.node(id);
      return [id, { x: x - NODE_WIDTH / 2, y: y - NODE_HEIGHT / 2 }];
    }),
  );
  return { positions, edges };
}
