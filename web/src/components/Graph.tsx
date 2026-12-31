import { Background, Controls, Handle, type Node, type NodeProps, Position, ReactFlow } from "@xyflow/react";
import { useMemo } from "react";
import { type GraphItem, layoutGraph, NODE_HEIGHT, NODE_WIDTH } from "../lib/graph.ts";
import { type ShownStatus, STATUS_LABEL, StatusGlyph } from "./Status.tsx";

export interface GraphNodeItem extends GraphItem {
  title: string;
  /** Absent for stories of a plan that does not exist yet. */
  status?: ShownStatus;
  detail?: string;
  live?: boolean;
}

type ItemNode = Node<{ item: GraphNodeItem }, "item">;

function ItemNodeView({ data: { item } }: NodeProps<ItemNode>) {
  return (
    <div className={`gnode ${item.live ? "live" : ""}`} style={{ width: NODE_WIDTH, height: NODE_HEIGHT }}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <span className="gnode-title">{item.title || "Untitled"}</span>
      <span className="gnode-meta">
        {item.status && <StatusGlyph status={item.status} size={13} />}
        {item.detail ?? (item.status && STATUS_LABEL[item.status])}
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const NODE_TYPES = { item: ItemNodeView };

export function Graph({ items, onOpen, controls = true }: {
  items: GraphNodeItem[];
  onOpen?: (id: string) => void;
  controls?: boolean;
}) {
  const { nodes, edges } = useMemo(() => {
    const layout = layoutGraph(items);
    return {
      nodes: items.map(
        (item): ItemNode => ({ id: item.id, type: "item", position: layout.positions.get(item.id)!, data: { item } }),
      ),
      edges: layout.edges,
    };
  }, [items]);
  // A changed set of nodes is a new graph: remount so that it is fitted into view again.
  const shape = nodes.map((node) => node.id).join() + edges.map((edge) => edge.id).join();
  return (
    <div className="graph">
      <ReactFlow
        key={shape}
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        fitView
        fitViewOptions={{ padding: "24px", maxZoom: 1 }}
        minZoom={0.2}
        nodesDraggable={false}
        nodesConnectable={false}
        onNodeClick={(_event, node) => onOpen?.(node.id)}
      >
        <Background color="var(--border-strong)" gap={20} />
        {controls && <Controls showInteractive={false} />}
      </ReactFlow>
    </div>
  );
}
