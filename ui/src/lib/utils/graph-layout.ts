/**
 * Auto-layout for conversation graphs (ELK layered layout).
 *
 * Pure computation with fixed node dimensions, so it runs without a rendered graph:
 * the Graph uses it for open conversations, and crud uses it to keep stored positions
 * right when nodes or edges change in an auto-layout conversation that is not open.
 */

import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkLabel, ElkNode, ElkPort } from 'elkjs/lib/elk-api';
import { NODE_DIMENSIONS, NODE_TYPES, EDGE_TYPES, TAG_HEIGHT, TAG_WIDTH } from '$lib/components/graph/utils/types.js';

/** Suffix for the stand-in node a hidden edge points at (its tag), as rendered by EdgeHidden. */
const SHADOW_NODE_SUFFIX = '_';

const elk = new ELK();

export interface LayoutNodeInput {
  id: string;
  type: string;
}

export interface LayoutEdgeInput {
  id: string;
  source: string;
  target: string;
  type: string;
}

export interface LayoutResult {
  /** New top-left position for every node that has a connection */
  positions: Map<string, { x: number; y: number }>;
  /** Nodes that take part in the layout (connected); unconnected nodes stay where they are */
  connectedNodeIds: Set<string>;
  /** ELK edge routes by edge id, for drawing */
  edges: Map<string, ElkExtendedEdge>;
}

function portId(source: string, target: string): string {
  return source + '.' + target;
}

function addPort(map: Map<string, ElkPort[]>, nodeId: string, port: ElkPort): void {
  const list = map.get(nodeId);
  if (list) list.push(port);
  else map.set(nodeId, [port]);
}

/**
 * Lay out a conversation. Edges whose ends are not in `nodes` are ignored. Hidden edges
 * point at a small tag next to their source instead of at their target.
 */
export async function computeAutoLayout(
  nodes: LayoutNodeInput[],
  edges: LayoutEdgeInput[],
  isVertical: boolean
): Promise<LayoutResult> {
  // Sort inputs so the Graph and crud (which load rows in different orders) get the same layout
  const byId = (a: { id: string }, b: { id: string }) =>
    Number(a.id) - Number(b.id) || a.id.localeCompare(b.id);
  nodes = [...nodes].sort(byId);
  edges = [...edges].sort(byId);

  const nodeIds = new Set(nodes.map((n) => n.id));
  const validEdges = edges.filter((e) => nodeIds.has(e.source) && nodeIds.has(e.target));

  const connectedNodeIds = new Set<string>();
  const shadowNodes: LayoutNodeInput[] = [];
  const elkEdges: ElkExtendedEdge[] = [];
  const nodeIdToPorts = new Map<string, ElkPort[]>();
  const sourcePortSide = isVertical ? 'SOUTH' : 'EAST';
  const targetPortSide = isVertical ? 'NORTH' : 'WEST';

  for (const edge of validEdges) {
    const isHidden = edge.type === EDGE_TYPES.HIDDEN;
    connectedNodeIds.add(edge.source);

    let edgeTarget = edge.target;
    if (isHidden) {
      edgeTarget = edge.source + '_' + edge.target + SHADOW_NODE_SUFFIX;
      shadowNodes.push({ id: edgeTarget, type: 'shadow' });
    }
    connectedNodeIds.add(edgeTarget);

    const sourcePort = portId(edge.source, edge.target);
    addPort(nodeIdToPorts, edge.source, { id: sourcePort, layoutOptions: { 'elk.port.side': sourcePortSide } } as ElkPort);
    const targetPort = portId(edgeTarget, edge.source);
    addPort(nodeIdToPorts, edgeTarget, { id: targetPort, layoutOptions: { 'elk.port.side': targetPortSide } } as ElkPort);

    elkEdges.push({
      id: edge.id,
      sources: [sourcePort],
      targets: [targetPort],
      labels: [{ text: ' ' }] as ElkLabel[],
    });
  }

  const defaultDimensions = NODE_DIMENSIONS[NODE_TYPES.DIALOGUE];
  const elkNodes: ElkNode[] = [...nodes, ...shadowNodes].map((node) => {
    const isConnected = connectedNodeIds.has(node.id);
    const dimensions =
      node.type === 'shadow'
        ? { width: TAG_WIDTH, height: TAG_HEIGHT }
        : (NODE_DIMENSIONS[node.type as keyof typeof NODE_DIMENSIONS] ?? defaultDimensions);
    return {
      id: node.id,
      width: isConnected ? dimensions.width : 0,
      height: isConnected ? dimensions.height : 0,
      ports: nodeIdToPorts.get(node.id) ?? [],
      layoutOptions: { 'elk.portConstraints': 'FIXED_SIDE' },
    };
  });

  const laidOut = await elk.layout({
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.layered.spacing.nodeNodeBetweenLayers': isVertical
        ? `${defaultDimensions.height / 5}`
        : `${defaultDimensions.width / 5}`,
      'elk.spacing.nodeNode': isVertical ? `${defaultDimensions.width / 3}` : `${defaultDimensions.height / 3}`,
      'elk.direction': isVertical ? 'DOWN' : 'RIGHT',
      'elk.edgeLabels.placement:': 'CENTER',
      'elk.spacing.edgeLabel': '0',
      'elk.spacing.edgeEdge': '40',
      'elk.spacing.edgeNode': '40',
      'elk.layered.spacing.edgeEdgeBetweenLayers': '40',
      'elk.layered.spacing.edgeNodeBetweenLayers': '40',
    },
    children: elkNodes,
    edges: elkEdges,
  });

  const positions = new Map<string, { x: number; y: number }>();
  for (const child of laidOut.children ?? []) {
    if (nodeIds.has(child.id) && connectedNodeIds.has(child.id)) {
      positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0 });
    }
  }
  const routedEdges = new Map<string, ElkExtendedEdge>(
    (laidOut.edges ?? []).map((e) => [e.id, e as ElkExtendedEdge])
  );

  return { positions, connectedNodeIds, edges: routedEdges };
}
