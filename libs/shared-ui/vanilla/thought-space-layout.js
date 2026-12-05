/*
 * Kyberion UI — pure layout & grouping helpers for Shared Thought Space
 * (Phase C-3). Dependency-free ES module so DOM tests and future React
 * projections can share identical deterministic coordinates.
 */

export const KB_THOUGHT_SPACE_VIEWS = Object.freeze(['board', 'graph', 'mindmap', 'outline']);
export const KB_THOUGHT_SPACE_MODES = Object.freeze(['calm', 'balanced', 'active']);
export const KB_THOUGHT_SPACE_DEFAULT_DWELL_MS = 400;

function compareNodes(a, b) {
  if (Boolean(a.pinned) !== Boolean(b.pinned)) {
    return a.pinned ? -1 : 1;
  }
  return String(a.id).localeCompare(String(b.id));
}

/**
 * Group nodes into ordered clusters (pinned nodes first inside each cluster),
 * placing unclustered nodes into a trailing `{ id: null, title: null, nodes }` bucket.
 */
export function groupNodesByCluster(nodes, clusters) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeClusters = Array.isArray(clusters)
    ? [...clusters].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    : [];

  const buckets = new Map();
  for (const cluster of safeClusters) {
    buckets.set(cluster.id, {
      id: cluster.id,
      title: cluster.title,
      color_token: cluster.color_token ?? null,
      nodes: [],
    });
  }
  const unclustered = [];

  for (const node of safeNodes) {
    if (node.cluster_id && buckets.has(node.cluster_id)) {
      buckets.get(node.cluster_id).nodes.push(node);
    } else {
      unclustered.push(node);
    }
  }

  const groups = [];
  for (const group of buckets.values()) {
    group.nodes.sort(compareNodes);
    groups.push(group);
  }
  if (unclustered.length > 0) {
    unclustered.sort(compareNodes);
    groups.push({ id: null, title: null, color_token: null, nodes: unclustered });
  }
  return groups;
}

/**
 * Compute deterministic node boxes and edge coordinates for SVG Graph view.
 * Explicit `node.position` coordinates are honored to preserve B16 layout stability.
 */
export function layoutGraphView(nodes, edges, options = {}) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const nodeWidth = options.nodeWidth ?? 200;
  const nodeHeight = options.nodeHeight ?? 52;
  const colGap = options.colGap ?? 236;
  const rowGap = options.rowGap ?? 88;
  const padX = options.padX ?? 24;
  const padY = options.padY ?? 24;
  const columns = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(Math.max(1, safeNodes.length)))));

  const byId = new Map();
  const positionedNodes = safeNodes.map((node, index) => {
    const hasExplicit =
      node.position && Number.isFinite(node.position.x) && Number.isFinite(node.position.y);
    const col = index % columns;
    const row = Math.floor(index / columns);
    const x = hasExplicit ? node.position.x : padX + col * colGap;
    const y = hasExplicit ? node.position.y : padY + row * rowGap;
    const placed = { id: node.id, x, y, width: nodeWidth, height: nodeHeight, node };
    byId.set(node.id, placed);
    return placed;
  });

  const positionedEdges = [];
  for (const edge of safeEdges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (!from || !to) continue;
    positionedEdges.push({
      from: edge.from,
      to: edge.to,
      relation: edge.relation,
      x1: from.x + from.width / 2,
      y1: from.y + from.height / 2,
      x2: to.x + to.width / 2,
      y2: to.y + to.height / 2,
    });
  }

  let maxX = 480;
  let maxY = 260;
  for (const placed of positionedNodes) {
    maxX = Math.max(maxX, placed.x + placed.width + padX);
    maxY = Math.max(maxY, placed.y + placed.height + padY);
  }

  return {
    width: Math.round(maxX),
    height: Math.round(maxY),
    nodes: positionedNodes,
    edges: positionedEdges,
  };
}

/**
 * Compute deterministic left-to-right radial tree layout for Mindmap view.
 */
export function layoutMindmapView(nodes, clusters, options = {}) {
  const groups = groupNodesByCluster(nodes, clusters);
  const rootTitle = options.rootTitle ?? 'Thought Space';
  const branchX = 228;
  const leafX = 472;
  const leafGapY = 58;
  const groupGapY = 24;
  const boxW = 204;
  const boxH = 42;

  const branches = [];
  const leaves = [];
  const paths = [];

  let cursorY = 28;
  for (const group of groups) {
    const count = Math.max(1, group.nodes.length);
    const spanH = count * leafGapY;
    const branchY = cursorY + (spanH - boxH) / 2;
    const branchId = group.id ?? '__general__';
    branches.push({
      id: branchId,
      title: group.title,
      x: branchX,
      y: branchY,
      width: boxW,
      height: boxH,
    });

    for (let i = 0; i < group.nodes.length; i += 1) {
      const node = group.nodes[i];
      const ly = cursorY + i * leafGapY;
      leaves.push({ id: node.id, x: leafX, y: ly, width: boxW, height: boxH, node });
      const sx = branchX + boxW;
      const sy = branchY + boxH / 2;
      const tx = leafX;
      const ty = ly + boxH / 2;
      const midX = Math.round((sx + tx) / 2);
      paths.push(`M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`);
    }

    cursorY += spanH + groupGapY;
  }

  const height = Math.max(240, cursorY + 20);
  const root = {
    id: '__root__',
    title: rootTitle,
    x: 20,
    y: Math.round(height / 2 - boxH / 2),
    width: 176,
    height: boxH,
  };

  for (const branch of branches) {
    const sx = root.x + root.width;
    const sy = root.y + root.height / 2;
    const tx = branch.x;
    const ty = branch.y + branch.height / 2;
    const midX = Math.round((sx + tx) / 2);
    paths.unshift(`M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`);
  }

  return {
    width: leafX + boxW + 32,
    height,
    root,
    branches,
    leaves,
    paths,
  };
}

/** Return true when a node has an active highlight window relative to `nowMs`. */
export function isNodeHighlighted(node, nowMs) {
  return Boolean(
    node && Number.isFinite(node.highlight_until_ms) && node.highlight_until_ms > nowMs
  );
}
