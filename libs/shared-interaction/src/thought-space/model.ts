/**
 * Shared Thought Space — core domain contracts and patch definitions.
 *
 * Pure, zero-I/O state vocabulary shared across internal (`presence-studio`) and
 * customer (`customer-room`) surfaces to support Asymmetric Multimodal Grounding:
 * humans speak and point (deixis), while AI maintains a persistent structured
 * visual workspace paired with real-time voice.
 */

import type { KnowledgeTier } from '@agent/core/foundation/knowledge-tier';

export const THOUGHT_SPACE_VERSION = '1.0.0' as const;

export const THOUGHT_SPACE_SURFACES = ['presence-studio', 'customer-room'] as const;
export type ThoughtSpaceSurface = (typeof THOUGHT_SPACE_SURFACES)[number];

export const THOUGHT_SPACE_VIEWS = ['board', 'graph', 'mindmap', 'outline'] as const;
export type ThoughtSpaceView = (typeof THOUGHT_SPACE_VIEWS)[number];

export const THOUGHT_SPACE_ATTENTION_MODES = ['calm', 'balanced', 'active'] as const;
export type ThoughtSpaceAttentionMode = (typeof THOUGHT_SPACE_ATTENTION_MODES)[number];

export const THOUGHT_NODE_KINDS = [
  'topic',
  'decision',
  'question',
  'risk',
  'requirement',
  'agenda_item',
] as const;
export type ThoughtNodeKind = (typeof THOUGHT_NODE_KINDS)[number];

export const THOUGHT_EDGE_RELATIONS = ['supports', 'contrasts', 'depends_on', 'detail_of'] as const;
export type ThoughtEdgeRelation = (typeof THOUGHT_EDGE_RELATIONS)[number];

export const THOUGHT_SHELF_KINDS = [
  'knowledge',
  'project_artifact',
  'decision',
  'web',
  'media',
  'agenda_attachment',
] as const;
export type ThoughtShelfKind = (typeof THOUGHT_SHELF_KINDS)[number];

export const THOUGHT_ARTIFACT_KINDS = ['a2ui', 'shelf_preview', 'media'] as const;
export type ThoughtArtifactKind = (typeof THOUGHT_ARTIFACT_KINDS)[number];

export const THOUGHT_BACKGROUND_TASK_KINDS = [
  'concept_extract',
  'summarize',
  'knowledge_retrieve',
  'web_retrieve',
  'visual_synthesize',
  'deep_consult',
] as const;
export type ThoughtBackgroundTaskKind = (typeof THOUGHT_BACKGROUND_TASK_KINDS)[number];

export const THOUGHT_BACKGROUND_TASK_STATUSES = ['running', 'done', 'throttled'] as const;
export type ThoughtBackgroundTaskStatus = (typeof THOUGHT_BACKGROUND_TASK_STATUSES)[number];

export const THOUGHT_ATTENTION_TARGET_KINDS = ['node', 'shelf', 'artifact'] as const;
export type ThoughtAttentionTargetKind = (typeof THOUGHT_ATTENTION_TARGET_KINDS)[number];

export const THOUGHT_SPACE_LIMITS = {
  maxNodes: 120,
  maxClusters: 24,
  maxEdges: 200,
  maxShelfItems: 40,
  maxOpenedArtifacts: 12,
  maxBackgroundTasks: 16,
} as const;

export interface ThoughtSpaceScope {
  surface: ThoughtSpaceSurface;
  tenant_slug?: string;
  organization_id?: string;
  project_id?: string;
  track_id?: string;
  outcome_id?: string;
  agenda_id?: string;
}

export interface ThoughtPosition {
  x: number;
  y: number;
}

export interface ThoughtNode {
  id: string;
  label: string;
  summary?: string;
  cluster_id?: string;
  kind: ThoughtNodeKind;
  pinned: boolean;
  status?: string;
  position?: ThoughtPosition;
  source_turn_ids: string[];
  highlight_until_ms?: number;
  updated_at?: string;
}

export interface ThoughtCluster {
  id: string;
  title: string;
  color_token?: string;
  order: number;
}

export interface ThoughtEdge {
  from: string;
  to: string;
  relation: ThoughtEdgeRelation;
}

export interface ThoughtShelfItem {
  id: string;
  title: string;
  snippet: string;
  kind: ThoughtShelfKind;
  source_ref: string;
  provenance_tier: KnowledgeTier;
  opened: boolean;
}

export interface ThoughtOpenedArtifact {
  id: string;
  kind: ThoughtArtifactKind;
  title: string;
  a2ui_messages?: Record<string, unknown>[];
  shelf_id?: string;
  media_url?: string;
  media_mime?: string;
  media_alt?: string;
  caption?: string;
  pinned: boolean;
}

export interface ThoughtBackgroundTask {
  task_id: string;
  kind: ThoughtBackgroundTaskKind;
  status: ThoughtBackgroundTaskStatus;
  label: string;
  updated_at?: string;
}

export interface ThoughtRunningSummary {
  title: string;
  bullets: string[];
  updated_at: string;
}

export interface ThoughtAttentionTarget {
  kind: ThoughtAttentionTargetKind;
  id: string;
  since_ms: number;
}

export interface ThoughtAttentionState {
  hover_target?: ThoughtAttentionTarget;
  pinned_ids: string[];
  active_view: ThoughtSpaceView;
  attention_mode: ThoughtSpaceAttentionMode;
}

export interface ThoughtSpaceState {
  version: typeof THOUGHT_SPACE_VERSION;
  session_id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  scope: ThoughtSpaceScope;
  running_summary: ThoughtRunningSummary;
  nodes: ThoughtNode[];
  clusters: ThoughtCluster[];
  edges: ThoughtEdge[];
  shelf: ThoughtShelfItem[];
  opened_artifacts: ThoughtOpenedArtifact[];
  attention: ThoughtAttentionState;
  background_tasks: ThoughtBackgroundTask[];
  last_background_batch_at_ms?: number;
}

export interface CreateThoughtSpaceInput {
  session_id: string;
  scope: ThoughtSpaceScope;
  title?: string;
  active_view?: ThoughtSpaceView;
  attention_mode?: ThoughtSpaceAttentionMode;
  now_ms?: number;
}

export type ThoughtSpacePatch =
  | { type: 'upsert_cluster'; cluster: ThoughtCluster }
  | {
      type: 'upsert_node';
      node: Omit<ThoughtNode, 'pinned' | 'source_turn_ids'> & {
        pinned?: boolean;
        source_turn_ids?: string[];
      };
    }
  | { type: 'remove_node'; node_id: string }
  | { type: 'upsert_edge'; edge: ThoughtEdge }
  | { type: 'set_running_summary'; title: string; bullets: string[] }
  | { type: 'upsert_shelf_item'; item: Omit<ThoughtShelfItem, 'opened'> }
  | {
      type: 'open_artifact';
      artifact: Omit<ThoughtOpenedArtifact, 'pinned'> & { pinned?: boolean };
    }
  | { type: 'close_artifact'; artifact_id: string }
  | { type: 'set_hover_target'; target: ThoughtAttentionTarget | null }
  | { type: 'toggle_pin_node'; node_id: string; pinned?: boolean }
  | { type: 'highlight_nodes'; node_ids: string[]; duration_ms?: number }
  | { type: 'set_active_view'; view: ThoughtSpaceView }
  | { type: 'set_attention_mode'; mode: ThoughtSpaceAttentionMode }
  | { type: 'upsert_background_task'; task: Omit<ThoughtBackgroundTask, 'updated_at'> }
  | { type: 'record_background_batch'; at_ms: number };

/** Format epoch milliseconds into an ISO-8601 timestamp string. */
export function toThoughtSpaceIso(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

/** Create a schema-valid initial Shared Thought Space state. */
export function createThoughtSpaceState(input: CreateThoughtSpaceInput): ThoughtSpaceState {
  const nowIso = toThoughtSpaceIso(input.now_ms ?? Date.now());
  return {
    version: THOUGHT_SPACE_VERSION,
    session_id: input.session_id,
    revision: 0,
    created_at: nowIso,
    updated_at: nowIso,
    scope: { ...input.scope },
    running_summary: {
      title: input.title ?? '',
      bullets: [],
      updated_at: nowIso,
    },
    nodes: [],
    clusters: [],
    edges: [],
    shelf: [],
    opened_artifacts: [],
    attention: {
      pinned_ids: [],
      active_view: input.active_view ?? 'board',
      attention_mode: input.attention_mode ?? 'balanced',
    },
    background_tasks: [],
  };
}
