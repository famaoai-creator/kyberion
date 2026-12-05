/**
 * Deixis (hover/pin joint attention), B16/B17 cognitive-load throttling, and
 * voice-prompt snapshot formatting for Shared Thought Space.
 */

import type {
  ThoughtAttentionTarget,
  ThoughtNode,
  ThoughtOpenedArtifact,
  ThoughtShelfItem,
  ThoughtSpaceAttentionMode,
  ThoughtSpaceState,
} from './model.js';

export const DEFAULT_HOVER_DWELL_MS = 400;

export interface ThoughtAttentionModePolicy {
  allowAutoBackground: boolean;
  minBatchIntervalMs: number;
  maxNodesPerBatch: number;
  allowAutoShelf: boolean;
}

export const THOUGHT_ATTENTION_MODE_POLICIES: Record<
  ThoughtSpaceAttentionMode,
  ThoughtAttentionModePolicy
> = {
  calm: {
    allowAutoBackground: false,
    minBatchIntervalMs: 8000,
    maxNodesPerBatch: 2,
    allowAutoShelf: false,
  },
  balanced: {
    allowAutoBackground: true,
    minBatchIntervalMs: 4000,
    maxNodesPerBatch: 4,
    allowAutoShelf: true,
  },
  active: {
    allowAutoBackground: true,
    minBatchIntervalMs: 2000,
    maxNodesPerBatch: 6,
    allowAutoShelf: true,
  },
};

export interface PendingHoverObservation {
  kind: ThoughtAttentionTarget['kind'];
  id: string;
  started_at_ms: number;
}

export interface BackgroundBatchGateResult {
  allowed: boolean;
  reason?: 'calm_mode_paused' | 'cooldown_active';
  policy: ThoughtAttentionModePolicy;
  retryAfterMs?: number;
}

export interface ThoughtSnapshotFocus {
  kind: ThoughtAttentionTarget['kind'];
  id: string;
  title: string;
  detail?: string;
}

export interface ThoughtContextSnapshot {
  revision: number;
  surface: ThoughtSpaceState['scope']['surface'];
  active_view: ThoughtSpaceState['attention']['active_view'];
  attention_mode: ThoughtSpaceAttentionMode;
  hover_focus: ThoughtSnapshotFocus | null;
  pinned_nodes: Array<{ id: string; label: string; kind: ThoughtNode['kind']; summary?: string }>;
  recent_nodes: Array<{ id: string; label: string; kind: ThoughtNode['kind'] }>;
  open_artifacts: Array<{ id: string; title: string; kind: ThoughtOpenedArtifact['kind'] }>;
  shelf_candidates: Array<{ id: string; title: string; kind: ThoughtShelfItem['kind'] }>;
  running_summary: { title: string; bullets: string[] };
}

/**
 * Promote a pointer hover observation to a confirmed Deixis target once it
 * has dwelled for at least `dwellMs` (default 400ms) to filter cursor noise.
 */
export function evaluateHoverDwell(
  pending: PendingHoverObservation | null | undefined,
  nowMs: number,
  dwellMs: number = DEFAULT_HOVER_DWELL_MS
): ThoughtAttentionTarget | null {
  if (!pending) return null;
  if (nowMs - pending.started_at_ms < dwellMs) return null;
  return {
    kind: pending.kind,
    id: pending.id,
    since_ms: pending.started_at_ms,
  };
}

/**
 * Gate automatic background visual/shelf updates against the active attention
 * mode and cooldown interval to prevent distraction and information overload.
 */
export function canApplyBackgroundBatch(
  state: ThoughtSpaceState,
  nowMs: number,
  options: { userRequested?: boolean } = {}
): BackgroundBatchGateResult {
  const policy = THOUGHT_ATTENTION_MODE_POLICIES[state.attention.attention_mode];
  if (options.userRequested) {
    return { allowed: true, policy };
  }
  if (!policy.allowAutoBackground) {
    return { allowed: false, reason: 'calm_mode_paused', policy };
  }
  const lastAt = state.last_background_batch_at_ms;
  if (lastAt !== undefined) {
    const elapsed = nowMs - lastAt;
    if (elapsed < policy.minBatchIntervalMs) {
      return {
        allowed: false,
        reason: 'cooldown_active',
        policy,
        retryAfterMs: policy.minBatchIntervalMs - elapsed,
      };
    }
  }
  return { allowed: true, policy };
}

function resolveHoverFocus(
  state: ThoughtSpaceState,
  target: ThoughtAttentionTarget | undefined
): ThoughtSnapshotFocus | null {
  if (!target) return null;
  if (target.kind === 'node') {
    const node = state.nodes.find((n) => n.id === target.id);
    return node ? { kind: 'node', id: node.id, title: node.label, detail: node.summary } : null;
  }
  if (target.kind === 'shelf') {
    const item = state.shelf.find((s) => s.id === target.id);
    return item ? { kind: 'shelf', id: item.id, title: item.title, detail: item.snippet } : null;
  }
  const artifact = state.opened_artifacts.find((a) => a.id === target.id);
  return artifact ? { kind: 'artifact', id: artifact.id, title: artifact.title } : null;
}

/**
 * Build a compact, bounded context snapshot for Voice Agent injection.
 * Pinned nodes and hovered elements take priority over unpinned items.
 */
export function buildThoughtContextSnapshot(
  state: ThoughtSpaceState,
  options: { maxRecentNodes?: number; maxShelfCandidates?: number } = {}
): ThoughtContextSnapshot {
  const maxRecent = options.maxRecentNodes ?? 8;
  const maxShelf = options.maxShelfCandidates ?? 6;
  const pinnedSet = new Set(state.attention.pinned_ids);

  const pinnedNodes = state.nodes
    .filter((n) => n.pinned || pinnedSet.has(n.id))
    .slice(0, 8)
    .map((n) => ({
      id: n.id,
      label: n.label,
      kind: n.kind,
      ...(n.summary ? { summary: n.summary } : {}),
    }));

  const recentNodes = state.nodes
    .filter((n) => !n.pinned && !pinnedSet.has(n.id))
    .slice(-maxRecent)
    .map((n) => ({ id: n.id, label: n.label, kind: n.kind }));

  return {
    revision: state.revision,
    surface: state.scope.surface,
    active_view: state.attention.active_view,
    attention_mode: state.attention.attention_mode,
    hover_focus: resolveHoverFocus(state, state.attention.hover_target),
    pinned_nodes: pinnedNodes,
    recent_nodes: recentNodes,
    open_artifacts: state.opened_artifacts.map((a) => ({
      id: a.id,
      title: a.title,
      kind: a.kind,
    })),
    shelf_candidates: state.shelf.slice(0, maxShelf).map((s) => ({
      id: s.id,
      title: s.title,
      kind: s.kind,
    })),
    running_summary: {
      title: state.running_summary.title,
      bullets: [...state.running_summary.bullets],
    },
  };
}

/**
 * Format a `ThoughtContextSnapshot` into a compact structural context block
 * suitable for both Kyberion Native reasoning prompts and External Realtime APIs.
 */
export function formatThoughtContextInstruction(snapshot: ThoughtContextSnapshot): string {
  const lines: string[] = [
    `[SHARED_THOUGHT_SPACE rev=${snapshot.revision} surface=${snapshot.surface} view=${snapshot.active_view} mode=${snapshot.attention_mode}]`,
  ];

  if (snapshot.hover_focus) {
    const detail = snapshot.hover_focus.detail ? ` — ${snapshot.hover_focus.detail}` : '';
    lines.push(
      `Pointing at (${snapshot.hover_focus.kind} ${snapshot.hover_focus.id}): ${snapshot.hover_focus.title}${detail}`
    );
  }
  if (snapshot.pinned_nodes.length > 0) {
    const list = snapshot.pinned_nodes.map((n) => `${n.id}:${n.label}`).join(' | ');
    lines.push(`Pinned: ${list}`);
  }
  if (snapshot.running_summary.title || snapshot.running_summary.bullets.length > 0) {
    const summaryText = [snapshot.running_summary.title, ...snapshot.running_summary.bullets]
      .filter(Boolean)
      .join(' ; ');
    lines.push(`Running summary: ${summaryText}`);
  }
  if (snapshot.open_artifacts.length > 0) {
    const list = snapshot.open_artifacts.map((a) => `${a.id}:${a.title}`).join(' | ');
    lines.push(`Open visuals: ${list}`);
  }
  if (snapshot.shelf_candidates.length > 0) {
    const list = snapshot.shelf_candidates.map((s) => `${s.id}:${s.title}`).join(' | ');
    lines.push(`Shelf references: ${list}`);
  }
  if (snapshot.recent_nodes.length > 0) {
    const list = snapshot.recent_nodes.map((n) => `${n.id}:${n.label}`).join(' | ');
    lines.push(`Active topics: ${list}`);
  }

  return lines.join('\n');
}
