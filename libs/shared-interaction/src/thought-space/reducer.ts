/**
 * Pure deterministic reducer for Shared Thought Space state patches.
 *
 * Enforces:
 * - Monotonic `revision` and updated timestamps
 * - Layout & pin stability on node updates (anti-churn for B16)
 * - Quiet Shelf invariant (`upsert_shelf_item` never auto-opens artifacts)
 * - Deterministic collection bounds (`THOUGHT_SPACE_LIMITS`)
 */

import {
  THOUGHT_SPACE_LIMITS,
  toThoughtSpaceIso,
  type ThoughtAttentionTarget,
  type ThoughtBackgroundTask,
  type ThoughtCluster,
  type ThoughtEdge,
  type ThoughtNode,
  type ThoughtOpenedArtifact,
  type ThoughtShelfItem,
  type ThoughtSpacePatch,
  type ThoughtSpaceState,
} from './model.js';

const DEFAULT_HIGHLIGHT_DURATION_MS = 6000;

function trimBounded<T>(
  items: readonly T[],
  maxItems: number,
  isProtected: (item: T) => boolean
): T[] {
  if (items.length <= maxItems) return [...items];
  const result = [...items];
  while (result.length > maxItems) {
    const evictIdx = result.findIndex((item) => !isProtected(item));
    if (evictIdx >= 0) {
      result.splice(evictIdx, 1);
    } else {
      result.shift();
    }
  }
  return result;
}

function mergeUniqueStrings(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set<string>(existing);
  const out = [...existing];
  for (const value of incoming) {
    if (!seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function derivePinnedIds(nodes: readonly ThoughtNode[]): string[] {
  return nodes.filter((node) => node.pinned).map((node) => node.id);
}

function upsertCluster(
  clusters: readonly ThoughtCluster[],
  incoming: ThoughtCluster
): ThoughtCluster[] {
  const idx = clusters.findIndex((c) => c.id === incoming.id);
  const next =
    idx >= 0
      ? clusters.map((c, i) => (i === idx ? { ...c, ...incoming } : c))
      : [...clusters, { ...incoming }];
  return trimBounded(next, THOUGHT_SPACE_LIMITS.maxClusters, () => false);
}

function upsertNode(
  nodes: readonly ThoughtNode[],
  incoming: Extract<ThoughtSpacePatch, { type: 'upsert_node' }>['node'],
  nowIso: string
): ThoughtNode[] {
  const existing = nodes.find((n) => n.id === incoming.id);
  const merged: ThoughtNode = {
    id: incoming.id,
    label: incoming.label,
    kind: incoming.kind,
    summary: incoming.summary !== undefined ? incoming.summary : existing?.summary,
    cluster_id: incoming.cluster_id !== undefined ? incoming.cluster_id : existing?.cluster_id,
    status: incoming.status !== undefined ? incoming.status : existing?.status,
    // Layout & pin stability (B16): keep prior position and pin unless explicitly changed.
    position: incoming.position !== undefined ? incoming.position : existing?.position,
    pinned: incoming.pinned !== undefined ? incoming.pinned : (existing?.pinned ?? false),
    highlight_until_ms:
      incoming.highlight_until_ms !== undefined
        ? incoming.highlight_until_ms
        : existing?.highlight_until_ms,
    source_turn_ids: mergeUniqueStrings(
      existing?.source_turn_ids ?? [],
      incoming.source_turn_ids ?? []
    ),
    updated_at: nowIso,
  };
  const next = existing
    ? nodes.map((n) => (n.id === incoming.id ? merged : n))
    : [...nodes, merged];
  return trimBounded(next, THOUGHT_SPACE_LIMITS.maxNodes, (n) => n.pinned);
}

function removeNodeAndIncident(
  state: ThoughtSpaceState,
  nodeId: string
): Pick<ThoughtSpaceState, 'nodes' | 'edges' | 'attention'> {
  const nodes = state.nodes.filter((n) => n.id !== nodeId);
  const edges = state.edges.filter((e) => e.from !== nodeId && e.to !== nodeId);
  const hoverTarget =
    state.attention.hover_target?.kind === 'node' && state.attention.hover_target.id === nodeId
      ? undefined
      : state.attention.hover_target;
  return {
    nodes,
    edges,
    attention: {
      ...state.attention,
      hover_target: hoverTarget,
      pinned_ids: derivePinnedIds(nodes),
    },
  };
}

function upsertEdge(edges: readonly ThoughtEdge[], incoming: ThoughtEdge): ThoughtEdge[] {
  const idx = edges.findIndex(
    (e) => e.from === incoming.from && e.to === incoming.to && e.relation === incoming.relation
  );
  const next =
    idx >= 0 ? edges.map((e, i) => (i === idx ? { ...incoming } : e)) : [...edges, { ...incoming }];
  return trimBounded(next, THOUGHT_SPACE_LIMITS.maxEdges, () => false);
}

function upsertShelfItem(
  shelf: readonly ThoughtShelfItem[],
  incoming: Omit<ThoughtShelfItem, 'opened'>
): ThoughtShelfItem[] {
  const existing = shelf.find((item) => item.id === incoming.id);
  // Quiet Shelf invariant: background additions never auto-open; preserve prior `opened`.
  const merged: ThoughtShelfItem = {
    ...incoming,
    opened: existing?.opened ?? false,
  };
  const next = existing
    ? shelf.map((item) => (item.id === incoming.id ? merged : item))
    : [...shelf, merged];
  return trimBounded(next, THOUGHT_SPACE_LIMITS.maxShelfItems, (item) => item.opened);
}

function openArtifact(
  artifacts: readonly ThoughtOpenedArtifact[],
  shelf: readonly ThoughtShelfItem[],
  incoming: Extract<ThoughtSpacePatch, { type: 'open_artifact' }>['artifact']
): { opened_artifacts: ThoughtOpenedArtifact[]; shelf: ThoughtShelfItem[] } {
  const existing = artifacts.find((a) => a.id === incoming.id);
  const merged: ThoughtOpenedArtifact = {
    ...incoming,
    a2ui_messages: incoming.a2ui_messages ? [...incoming.a2ui_messages] : existing?.a2ui_messages,
    media_url: incoming.media_url ?? existing?.media_url,
    media_mime: incoming.media_mime ?? existing?.media_mime,
    media_alt: incoming.media_alt ?? existing?.media_alt,
    caption: incoming.caption ?? existing?.caption,
    pinned: incoming.pinned ?? existing?.pinned ?? false,
  };
  const nextArtifacts = existing
    ? artifacts.map((a) => (a.id === incoming.id ? merged : a))
    : [...artifacts, merged];
  const boundedArtifacts = trimBounded(
    nextArtifacts,
    THOUGHT_SPACE_LIMITS.maxOpenedArtifacts,
    (a) => a.pinned
  );
  const nextShelf = incoming.shelf_id
    ? shelf.map((item) => (item.id === incoming.shelf_id ? { ...item, opened: true } : item))
    : [...shelf];
  return { opened_artifacts: boundedArtifacts, shelf: nextShelf };
}

function closeArtifact(
  state: ThoughtSpaceState,
  artifactId: string
): Pick<ThoughtSpaceState, 'opened_artifacts' | 'shelf' | 'attention'> {
  const target = state.opened_artifacts.find((a) => a.id === artifactId);
  const openedArtifacts = state.opened_artifacts.filter((a) => a.id !== artifactId);
  const shelf = target?.shelf_id
    ? state.shelf.map((item) => (item.id === target.shelf_id ? { ...item, opened: false } : item))
    : state.shelf;
  const hoverTarget =
    state.attention.hover_target?.kind === 'artifact' &&
    state.attention.hover_target.id === artifactId
      ? undefined
      : state.attention.hover_target;
  return {
    opened_artifacts: openedArtifacts,
    shelf,
    attention: {
      ...state.attention,
      hover_target: hoverTarget,
    },
  };
}

function setHoverTarget(
  attention: ThoughtSpaceState['attention'],
  target: ThoughtAttentionTarget | null
): ThoughtSpaceState['attention'] {
  if (!target) {
    const { hover_target: _removed, ...rest } = attention;
    return rest;
  }
  return {
    ...attention,
    hover_target: { ...target },
  };
}

function upsertBackgroundTask(
  tasks: readonly ThoughtBackgroundTask[],
  incoming: Omit<ThoughtBackgroundTask, 'updated_at'>,
  nowIso: string
): ThoughtBackgroundTask[] {
  const existingIdx = tasks.findIndex((t) => t.task_id === incoming.task_id);
  const merged: ThoughtBackgroundTask = {
    ...incoming,
    updated_at: nowIso,
  };
  const next =
    existingIdx >= 0 ? tasks.map((t, i) => (i === existingIdx ? merged : t)) : [...tasks, merged];
  return trimBounded(next, THOUGHT_SPACE_LIMITS.maxBackgroundTasks, (t) => t.status === 'running');
}

/** Apply a single patch to `ThoughtSpaceState`, returning the next immutable state. */
export function applyThoughtSpacePatch(
  state: ThoughtSpaceState,
  patch: ThoughtSpacePatch,
  nowMs: number = Date.now()
): ThoughtSpaceState {
  const nowIso = toThoughtSpaceIso(nowMs);
  const base: ThoughtSpaceState = {
    ...state,
    revision: state.revision + 1,
    updated_at: nowIso,
  };

  switch (patch.type) {
    case 'upsert_cluster':
      return { ...base, clusters: upsertCluster(state.clusters, patch.cluster) };

    case 'upsert_node': {
      const nodes = upsertNode(state.nodes, patch.node, nowIso);
      return {
        ...base,
        nodes,
        attention: { ...state.attention, pinned_ids: derivePinnedIds(nodes) },
      };
    }

    case 'remove_node':
      return { ...base, ...removeNodeAndIncident(state, patch.node_id) };

    case 'upsert_edge':
      return { ...base, edges: upsertEdge(state.edges, patch.edge) };

    case 'set_running_summary':
      return {
        ...base,
        running_summary: {
          title: patch.title,
          bullets: patch.bullets.slice(0, 10),
          updated_at: nowIso,
        },
      };

    case 'upsert_shelf_item':
      return { ...base, shelf: upsertShelfItem(state.shelf, patch.item) };

    case 'open_artifact':
      return { ...base, ...openArtifact(state.opened_artifacts, state.shelf, patch.artifact) };

    case 'close_artifact':
      return { ...base, ...closeArtifact(state, patch.artifact_id) };

    case 'set_hover_target':
      return { ...base, attention: setHoverTarget(state.attention, patch.target) };

    case 'toggle_pin_node': {
      const nodes = state.nodes.map((node) => {
        if (node.id !== patch.node_id) return node;
        const pinned = patch.pinned !== undefined ? patch.pinned : !node.pinned;
        return { ...node, pinned, updated_at: nowIso };
      });
      return {
        ...base,
        nodes,
        attention: { ...state.attention, pinned_ids: derivePinnedIds(nodes) },
      };
    }

    case 'highlight_nodes': {
      const targetSet = new Set(patch.node_ids);
      const untilMs = nowMs + (patch.duration_ms ?? DEFAULT_HIGHLIGHT_DURATION_MS);
      const nodes = state.nodes.map((node) =>
        targetSet.has(node.id) ? { ...node, highlight_until_ms: untilMs } : node
      );
      return { ...base, nodes };
    }

    case 'set_active_view':
      return { ...base, attention: { ...state.attention, active_view: patch.view } };

    case 'set_attention_mode':
      return { ...base, attention: { ...state.attention, attention_mode: patch.mode } };

    case 'upsert_background_task':
      return {
        ...base,
        background_tasks: upsertBackgroundTask(state.background_tasks, patch.task, nowIso),
      };

    case 'record_background_batch':
      return { ...base, last_background_batch_at_ms: patch.at_ms };
  }
}

/** Apply an ordered list of patches to `ThoughtSpaceState`. */
export function applyThoughtSpacePatches(
  state: ThoughtSpaceState,
  patches: readonly ThoughtSpacePatch[],
  nowMs: number = Date.now()
): ThoughtSpaceState {
  let current = state;
  for (const patch of patches) {
    current = applyThoughtSpacePatch(current, patch, nowMs);
  }
  return current;
}
