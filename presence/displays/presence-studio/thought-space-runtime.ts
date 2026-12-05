/**
 * Shared Thought Space session runtime and background workers for Presence Studio
 * (Phase A-1, SHARED_THOUGHT_SPACE_PLAN_2026-12-04.ja.md).
 *
 * Ties Phase C-1 (`ThoughtSpaceSessionCoordinator`), Phase C-2
 * (`KyberionNativeThoughtDialogueAdapter` + `selectThoughtDialogueTransport`),
 * server-resolved tenant knowledge retrieval (`queryTenantKnowledge`), and
 * on-demand A2UI `ui:table` / `ui:flow` synthesis into an operator-scoped runtime.
 */

import { randomUUID } from 'node:crypto';
import { withExecutionContext } from '@agent/core/authority';
import { logger } from '@agent/core/core';
import { getRegisteredEnvText } from '@agent/core/foundation';
import { normalizeLocale, type SupportedLocale } from '@agent/core/foundation/locale-normalize';
import { getReasoningBackend } from '@agent/core/reasoning/reasoning-backend';
import { t as catalogT } from '@agent/core/t';
import {
  queryTenantKnowledge,
  type TenantKnowledgeHit,
} from '@agent/core/tenant-knowledge-retrieval';
import {
  buildThoughtContextSnapshot,
  canApplyBackgroundBatch,
  createThoughtSpaceState,
  ThoughtSpaceSessionCoordinator,
  type ThoughtAttentionTarget,
  type ThoughtBackgroundNote,
  type ThoughtDialogueTransportKind,
  type ThoughtNodeKind,
  type ThoughtOpenedArtifact,
  type ThoughtSpaceAttentionMode,
  type ThoughtSpacePatch,
  type ThoughtSpaceState,
  type ThoughtSpaceView,
} from '@agent/shared-interaction';
import {
  KyberionNativeThoughtDialogueAdapter,
  selectThoughtDialogueTransport,
  type KyberionNativeReplyInput,
  type KyberionNativeReplyOutput,
} from '@agent/shared-voice';
import {
  buildThoughtSpacePromotionDraft,
  type ThoughtSpacePromotionDraft,
  type ThoughtSpacePromotionTarget,
} from './thought-space-promotions.js';

export interface ThoughtSpaceTranscriptEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  at: string;
}

export interface CreateThoughtSpaceSessionInput {
  tenantSlug?: string;
  projectId?: string;
  title?: string;
  locale?: string;
  preferredTransport?: ThoughtDialogueTransportKind;
  localOnly?: boolean;
  attentionMode?: ThoughtSpaceAttentionMode;
}

export type ThoughtSpaceAttentionAction =
  | { kind: 'hover'; target: ThoughtAttentionTarget }
  | { kind: 'clear_hover' }
  | { kind: 'pin'; node_id: string; pinned?: boolean }
  | { kind: 'view'; view: ThoughtSpaceView }
  | { kind: 'mode'; mode: ThoughtSpaceAttentionMode }
  | { kind: 'open_shelf'; shelf_id: string }
  | { kind: 'close_artifact'; artifact_id: string }
  | { kind: 'synthesize_visual'; visual_kind: 'table' | 'flow' | 'chart' | 'sequence' | 'sketch' }
  | { kind: 'add_media'; title: string; media_url: string; media_mime?: string; caption?: string }
  | { kind: 'switch_transport'; preferred?: ThoughtDialogueTransportKind; local_only?: boolean };

export type RetrieveTenantKnowledgeFn = (input: {
  tenantSlug: string;
  topic: string;
  limit: number;
}) => Promise<readonly TenantKnowledgeHit[]>;

export interface ThoughtSpaceRuntimeOptions {
  maxSessions?: number;
  now?: () => number;
  retrieveKnowledge?: RetrieveTenantKnowledgeFn;
  replyGenerator?: (
    input: KyberionNativeReplyInput & { locale: SupportedLocale }
  ) => Promise<KyberionNativeReplyOutput>;
  geminiLiveAvailable?: () => boolean;
}

const MAX_SESSIONS_DEFAULT = 32;
const MAX_HISTORY_ENTRIES = 60;

interface ManagedSession {
  id: string;
  tenantSlug?: string;
  locale: SupportedLocale;
  localOnly: boolean;
  preferredTransport?: ThoughtDialogueTransportKind;
  transport: 'kyberion_native' | 'gemini_live';
  coordinator: ThoughtSpaceSessionCoordinator;
  adapter: KyberionNativeThoughtDialogueAdapter;
  history: ThoughtSpaceTranscriptEntry[];
  listeners: Set<(state: ThoughtSpaceState) => void>;
  createdAtMs: number;
}

function classifyClauseKind(clause: string): ThoughtNodeKind {
  if (/[?\uff1f]|^(why|how|what|when|which)\b/iu.test(clause)) return 'question';
  if (/\b(decid|chose|approve)\w*/iu.test(clause)) return 'decision';
  if (/\b(risk|concern|issue|blocker)\w*/iu.test(clause)) return 'risk';
  if (/\b(must|need|require)\w*/iu.test(clause)) return 'requirement';
  return 'topic';
}

function splitMeaningfulClauses(text: string): string[] {
  return text
    .split(/(?:[\n\u3002\uff01\uff1f\uff1b!?;]+|\.\s+|\.$)/u)
    .map((part) => part.trim())
    .filter((part) => part.length >= 4);
}

/**
 * Derive structured concept patches and an updated running summary from a
 * completed turn without disturbing existing node coordinates or pin states.
 */
export function extractThoughtSpaceUpdates(input: {
  state: ThoughtSpaceState;
  userText: string;
  assistantText: string;
  turnId: string;
  maxNodes?: number;
}): ThoughtSpacePatch[] {
  const patches: ThoughtSpacePatch[] = [];
  const existingCount = input.state.nodes.length;
  const maxNew = Math.max(1, input.maxNodes ?? 4);
  const clusterId = input.state.clusters[0]?.id ?? 'cluster-discussion';

  if (!input.state.clusters.some((c) => c.id === clusterId)) {
    patches.push({
      type: 'upsert_cluster',
      cluster: {
        id: clusterId,
        title: input.state.running_summary.title || 'Dialogue',
        order: 0,
      },
    });
  }

  const anchorId =
    input.state.attention.hover_target?.kind === 'node'
      ? input.state.attention.hover_target.id
      : input.state.attention.pinned_ids[0];

  const clauses = splitMeaningfulClauses(input.userText).slice(0, maxNew);
  let seq = existingCount;
  for (const clause of clauses) {
    seq += 1;
    const nodeId = `node-${seq}`;
    const label = clause.length <= 56 ? clause : `${clause.slice(0, 55)}…`;
    patches.push({
      type: 'upsert_node',
      node: {
        id: nodeId,
        label,
        ...(clause.length > 56 ? { summary: clause } : {}),
        cluster_id: clusterId,
        kind: classifyClauseKind(clause),
        source_turn_ids: [input.turnId],
      },
    });
    if (anchorId && anchorId !== nodeId) {
      patches.push({
        type: 'upsert_edge',
        edge: { from: anchorId, to: nodeId, relation: 'detail_of' },
      });
    }
  }

  const prevBullets = input.state.running_summary.bullets;
  const userSummary = input.userText.trim().slice(0, 120);
  const nextBullets = userSummary ? [...prevBullets, userSummary].slice(-6) : prevBullets;

  patches.push({
    type: 'set_running_summary',
    title: input.state.running_summary.title || userSummary.slice(0, 48),
    bullets: nextBullets,
  });

  return patches;
}

/**
 * Retrieve viewer-scoped tenant knowledge hits into Quiet Shelf items
 * (`opened: false` enforced by the reducer). Fails open to `[]`.
 */
export async function retrieveThoughtSpaceShelfItems(input: {
  topic: string;
  tenantSlug?: string;
  limit?: number;
  retrieveFn?: RetrieveTenantKnowledgeFn;
}): Promise<ThoughtSpacePatch[]> {
  if (!input.topic.trim()) return [];
  if (!input.tenantSlug && !input.retrieveFn) return [];
  const limit = input.limit ?? 3;
  try {
    const retrieve =
      input.retrieveFn ??
      ((params: { tenantSlug: string; topic: string; limit: number }) =>
        withExecutionContext('ecosystem_architect', () =>
          queryTenantKnowledge({
            tenantSlug: params.tenantSlug,
            topic: params.topic,
            limit: params.limit,
          })
        ));
    const hits = await retrieve({
      tenantSlug: input.tenantSlug ?? 'default',
      topic: input.topic,
      limit,
    });
    return hits.slice(0, limit).map((hit, idx) => ({
      type: 'upsert_shelf_item',
      item: {
        id: `shelf-${hit.source_sha256?.slice(0, 10) || idx}-${Buffer.from(hit.path).toString('base64url').slice(0, 10)}`,
        title: hit.title,
        snippet: hit.excerpt,
        kind: 'knowledge',
        source_ref: hit.path,
        provenance_tier: 'confidential',
      },
    }));
  } catch (err) {
    logger.warn(`[thought-space] shelf knowledge retrieval degraded: ${String(err)}`);
    return [];
  }
}

/**
 * Build a validated `kyberion-base` A2UI artifact (`ui:table` or `ui:flow`)
 * from the active `ThoughtSpaceState`.
 */
export function synthesizeThoughtSpaceA2UI(
  state: ThoughtSpaceState,
  kind: 'table' | 'flow' | 'chart' | 'sequence' | 'sketch',
  nowMs: number = Date.now(),
  locale: SupportedLocale = 'en'
): ThoughtOpenedArtifact {
  const pinnedSet = new Set(state.attention.pinned_ids);
  const prioritized = [
    ...state.nodes.filter((n) => n.pinned || pinnedSet.has(n.id)),
    ...state.nodes.filter((n) => !n.pinned && !pinnedSet.has(n.id)),
  ].slice(0, 12);

  if (kind === 'table') {
    return {
      id: `artifact-table-${nowMs}`,
      kind: 'a2ui',
      title: catalogT('presence_studio:thought_space_synthesize_table', undefined, locale),
      pinned: false,
      a2ui_messages: [
        {
          id: `ts-table-${nowMs}`,
          type: 'ui:table',
          props: {
            columns: [
              { key: 'label', label: 'Topic' },
              { key: 'kind', label: 'Type' },
              { key: 'pinned', label: 'Pinned' },
            ],
            rows: prioritized.map((n) => ({
              label: n.label,
              kind: n.kind,
              pinned: n.pinned ? 'yes' : 'no',
            })),
          },
        },
      ],
    };
  }

  if (kind === 'chart') {
    const counts = new Map<string, number>();
    for (const node of state.nodes) {
      counts.set(node.kind, (counts.get(node.kind) ?? 0) + 1);
    }
    const segments =
      counts.size > 0
        ? [...counts.entries()].map(([label, value]) => ({ label, value }))
        : [
            { label: 'topic', value: 1 },
            { label: 'requirement', value: 1 },
            { label: 'decision', value: 1 },
          ];
    return {
      id: `artifact-chart-${nowMs}`,
      kind: 'a2ui',
      title: catalogT('presence_studio:thought_space_synthesize_chart', undefined, locale),
      pinned: false,
      a2ui_messages: [
        {
          id: `ts-donut-${nowMs}`,
          type: 'ui:donut',
          props: {
            title: state.running_summary.title || 'Balance',
            segments,
          },
        },
        {
          id: `ts-bar-${nowMs}`,
          type: 'ui:bar-chart',
          props: {
            data: segments,
          },
        },
      ],
    };
  }

  if (kind === 'sequence') {
    const seqMessages =
      prioritized.length > 0
        ? prioritized.slice(0, 6).flatMap((node, idx) => [
            {
              from: 'user',
              to: 'kyberion',
              label: node.label.slice(0, 32),
              at: `#${idx + 1}`,
            },
            {
              from: 'kyberion',
              to: 'board',
              label: `${node.kind}: ${node.id}`,
              kind: 'reply',
              status: node.pinned ? 'active' : 'done',
            },
          ])
        : [
            { from: 'user', to: 'kyberion', label: 'Speak or point', at: '1' },
            {
              from: 'kyberion',
              to: 'board',
              label: 'Extract & organize',
              kind: 'reply',
              status: 'done',
            },
            { from: 'kyberion', to: 'user', label: 'Clarify next step', kind: 'reply' },
          ];
    return {
      id: `artifact-sequence-${nowMs}`,
      kind: 'a2ui',
      title: catalogT('presence_studio:thought_space_synthesize_sequence', undefined, locale),
      pinned: false,
      a2ui_messages: [
        {
          id: `ts-seq-${nowMs}`,
          type: 'ui:sequence',
          props: {
            participants: [
              { id: 'user', label: 'Participant' },
              { id: 'kyberion', label: 'Kyberion' },
              { id: 'board', label: 'Thought Space' },
            ],
            messages: seqMessages,
          },
        },
      ],
    };
  }

  if (kind === 'sketch') {
    const sketchName = `ts-sketch-${nowMs}`;
    return {
      id: `artifact-sketch-${nowMs}`,
      kind: 'a2ui',
      title: catalogT('presence_studio:thought_space_synthesize_sketch', undefined, locale),
      pinned: true,
      a2ui_messages: [
        {
          id: `ts-sketch-${nowMs}`,
          type: 'ui:sketch-board',
          props: {
            name: sketchName,
            label: catalogT('presence_studio:thought_space_synthesize_sketch', undefined, locale),
            background: 'light',
            canvas_width: 960,
            canvas_height: 460,
            accept_image_drop: true,
            show_download: true,
          },
        },
        {
          id: `ts-sketch-save-${nowMs}`,
          type: 'ui:button',
          props: {
            label: catalogT('presence_studio:thought_space_save_sketch', undefined, locale),
            variant: 'primary',
            action: {
              id: 'thought_space.save_sketch',
              payload: { name: sketchName },
            },
          },
        },
      ],
    };
  }

  const flowNodes =
    prioritized.length > 0
      ? prioritized.map((n) => ({
          id: n.id,
          label: n.label,
          status: n.pinned ? 'active' : 'pending',
        }))
      : [
          { id: 'step-1', label: 'Capture idea', status: 'active' },
          { id: 'step-2', label: 'Group & align', status: 'pending' },
          { id: 'step-3', label: 'Promote outcome', status: 'pending' },
        ];
  const explicitEdges = state.edges
    .filter(
      (e) => prioritized.some((n) => n.id === e.from) && prioritized.some((n) => n.id === e.to)
    )
    .map((e) => ({
      from: e.from,
      to: e.to,
      label: e.relation,
    }));
  const flowEdges =
    explicitEdges.length > 0
      ? explicitEdges
      : flowNodes.slice(0, -1).map((node, index) => ({
          from: node.id,
          to: flowNodes[index + 1]!.id,
          label: 'next',
        }));

  return {
    id: `artifact-flow-${nowMs}`,
    kind: 'a2ui',
    title: catalogT('presence_studio:thought_space_synthesize_flow', undefined, locale),
    pinned: false,
    a2ui_messages: [
      {
        id: `ts-flow-${nowMs}`,
        type: 'ui:flow',
        props: {
          nodes: flowNodes,
          edges: flowEdges,
        },
      },
    ],
  };
}

async function defaultGenerateReply(
  input: KyberionNativeReplyInput & { locale: SupportedLocale }
): Promise<KyberionNativeReplyOutput> {
  try {
    const backend = getReasoningBackend();
    if (backend && backend.name !== 'stub') {
      const prompt = [
        input.systemContext,
        '',
        `User: ${input.userText}`,
        'Reply concisely in the same language as the user.',
      ]
        .filter(Boolean)
        .join('\n');
      const replyText = (await backend.prompt(prompt)).trim();
      if (replyText) {
        return { text: replyText };
      }
    }
  } catch (err) {
    logger.warn(`[thought-space] reasoning backend fallback triggered: ${String(err)}`);
  }

  const focus = input.snapshot?.hover_focus;
  const pinned = input.snapshot?.pinned_nodes ?? [];
  const focusLabel = focus?.title ?? pinned[0]?.label;
  const highlightIds = focus?.kind === 'node' ? [focus.id] : pinned[0] ? [pinned[0].id] : undefined;

  const text = focusLabel
    ? catalogT(
        'presence_studio:thought_space_reply_captured_focus',
        { focus: focusLabel, text: input.userText },
        input.locale
      )
    : catalogT(
        'presence_studio:thought_space_reply_captured',
        { text: input.userText },
        input.locale
      );

  return { text, highlightIds };
}

function isGeminiLiveConfigured(): boolean {
  return Boolean(
    getRegisteredEnvText('KYBERION_GEMINI_API_KEY') || getRegisteredEnvText('GEMINI_API_KEY')
  );
}

/**
 * Manages live Shared Thought Space sessions for Presence Studio.
 */
export class ThoughtSpaceRuntimeManager {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly maxSessions: number;
  private readonly now: () => number;

  constructor(private readonly options: ThoughtSpaceRuntimeOptions = {}) {
    this.maxSessions = options.maxSessions ?? MAX_SESSIONS_DEFAULT;
    this.now = options.now ?? (() => Date.now());
  }

  isGeminiLiveAvailable(): boolean {
    return (this.options.geminiLiveAvailable ?? isGeminiLiveConfigured)();
  }

  async createSession(input: CreateThoughtSpaceSessionInput): Promise<{
    session_id: string;
    transport: 'kyberion_native' | 'gemini_live';
    local_only: boolean;
    gemini_live_available: boolean;
    state: ThoughtSpaceState;
    history: ThoughtSpaceTranscriptEntry[];
  }> {
    this.evictIfFull();
    const nowMs = this.now();
    const id = `ts-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const locale = normalizeLocale(input.locale) ?? 'ja';
    const localOnly = Boolean(input.localOnly);
    const geminiAvailable = this.isGeminiLiveAvailable();
    const transport = selectThoughtDialogueTransport({
      preferred: input.preferredTransport,
      geminiLiveAvailable: geminiAvailable,
      localOnly,
    });

    const initialState = createThoughtSpaceState({
      session_id: id,
      scope: {
        surface: 'presence-studio',
        ...(input.tenantSlug ? { tenant_slug: input.tenantSlug } : {}),
        ...(input.projectId ? { project_id: input.projectId } : {}),
      },
      title: input.title,
      attention_mode: input.attentionMode ?? 'balanced',
      now_ms: nowMs,
    });

    const replyFn = this.options.replyGenerator ?? defaultGenerateReply;
    const adapter = new KyberionNativeThoughtDialogueAdapter({
      transcribe: async () => '',
      generateReply: (replyInput) => replyFn({ ...replyInput, locale }),
      now: this.now,
    });

    const coordinator = new ThoughtSpaceSessionCoordinator({
      initialState,
      port: adapter,
    });

    const listeners = new Set<(state: ThoughtSpaceState) => void>();
    coordinator.subscribe((nextState) => {
      for (const listener of listeners) listener(nextState);
    });

    await adapter.connect(buildThoughtContextSnapshot(initialState));

    const session: ManagedSession = {
      id,
      tenantSlug: input.tenantSlug,
      locale,
      localOnly,
      preferredTransport: input.preferredTransport,
      transport,
      coordinator,
      adapter,
      history: [],
      listeners,
      createdAtMs: nowMs,
    };
    this.sessions.set(id, session);

    return {
      session_id: id,
      transport,
      local_only: localOnly,
      gemini_live_available: geminiAvailable,
      state: coordinator.getState(),
      history: [],
    };
  }

  getSession(sessionId: string): ManagedSession | null {
    return this.sessions.get(sessionId) ?? null;
  }

  getSnapshot(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    return {
      session_id: session.id,
      transport: session.transport,
      local_only: session.localOnly,
      gemini_live_available: this.isGeminiLiveAvailable(),
      state: session.coordinator.getState(),
      history: [...session.history],
    };
  }

  subscribe(sessionId: string, listener: (state: ThoughtSpaceState) => void): () => void {
    const session = this.sessions.get(sessionId);
    if (!session) return () => {};
    session.listeners.add(listener);
    return () => {
      session.listeners.delete(listener);
    };
  }

  async submitTurn(
    sessionId: string,
    text: string
  ): Promise<{
    reply: string;
    state: ThoughtSpaceState;
    history: ThoughtSpaceTranscriptEntry[];
    transport: 'kyberion_native' | 'gemini_live';
  } | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    const cleanText = text.trim();
    const nowMs = this.now();
    const turnId = `turn-${session.history.length + 1}`;
    this.appendHistory(session, {
      id: `${turnId}-u`,
      role: 'user',
      text: cleanText,
      at: new Date(nowMs).toISOString(),
    });

    session.coordinator.applyPatch(
      {
        type: 'upsert_background_task',
        task: {
          task_id: 'bg-extract',
          kind: 'concept_extract',
          status: 'running',
          label: 'Concept map',
        },
      },
      nowMs
    );

    let assistantReply = '';
    const unsub = session.adapter.onEvent((event) => {
      if (event.type === 'assistant_text_delta') {
        assistantReply = assistantReply ? `${assistantReply} ${event.text}` : event.text;
      }
    });

    try {
      await session.adapter.sendTextTurn(cleanText);
    } finally {
      unsub();
    }

    this.appendHistory(session, {
      id: `${turnId}-a`,
      role: 'assistant',
      text: assistantReply,
      at: new Date(this.now()).toISOString(),
    });

    await this.runBackgroundWorkers(session, cleanText, assistantReply, turnId);

    return {
      reply: assistantReply,
      state: session.coordinator.getState(),
      history: [...session.history],
      transport: session.transport,
    };
  }

  applyAttention(
    sessionId: string,
    action: ThoughtSpaceAttentionAction
  ): {
    state: ThoughtSpaceState;
    transport: 'kyberion_native' | 'gemini_live';
    local_only: boolean;
  } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const nowMs = this.now();

    switch (action.kind) {
      case 'hover':
        session.coordinator.applyPatch({ type: 'set_hover_target', target: action.target }, nowMs);
        session.adapter.updateContextSnapshot(session.coordinator.getSnapshot());
        break;
      case 'clear_hover':
        session.coordinator.clearHover(nowMs);
        break;
      case 'pin':
        session.coordinator.togglePin(action.node_id, action.pinned, nowMs);
        break;
      case 'view':
        session.coordinator.applyPatch({ type: 'set_active_view', view: action.view }, nowMs);
        break;
      case 'mode':
        session.coordinator.applyPatch({ type: 'set_attention_mode', mode: action.mode }, nowMs);
        break;
      case 'open_shelf': {
        const shelfItem = session.coordinator
          .getState()
          .shelf.find((item) => item.id === action.shelf_id);
        if (shelfItem) {
          session.coordinator.applyPatch(
            {
              type: 'open_artifact',
              artifact: {
                id: `preview:${shelfItem.id}`,
                kind: shelfItem.kind === 'media' ? 'media' : 'shelf_preview',
                title: shelfItem.title,
                shelf_id: shelfItem.id,
              },
            },
            nowMs
          );
          session.adapter.updateContextSnapshot(session.coordinator.getSnapshot());
        }
        break;
      }
      case 'close_artifact':
        session.coordinator.applyPatch(
          { type: 'close_artifact', artifact_id: action.artifact_id },
          nowMs
        );
        break;
      case 'synthesize_visual': {
        const artifact = synthesizeThoughtSpaceA2UI(
          session.coordinator.getState(),
          action.visual_kind,
          nowMs,
          session.locale
        );
        session.coordinator.applyPatch({ type: 'open_artifact', artifact }, nowMs);
        session.adapter.updateContextSnapshot(session.coordinator.getSnapshot());
        break;
      }
      case 'add_media': {
        session.coordinator.applyPatch(
          {
            type: 'open_artifact',
            artifact: {
              id: `media-${nowMs}`,
              kind: 'media',
              title: action.title,
              media_url: action.media_url,
              ...(action.media_mime ? { media_mime: action.media_mime } : {}),
              media_alt: action.title,
              ...(action.caption ? { caption: action.caption } : {}),
              pinned: true,
            },
          },
          nowMs
        );
        session.adapter.updateContextSnapshot(session.coordinator.getSnapshot());
        break;
      }
      case 'switch_transport':
        if (action.local_only !== undefined) session.localOnly = action.local_only;
        if (action.preferred !== undefined) session.preferredTransport = action.preferred;
        session.transport = selectThoughtDialogueTransport({
          preferred: session.preferredTransport,
          geminiLiveAvailable: this.isGeminiLiveAvailable(),
          localOnly: session.localOnly,
        });
        break;
    }

    return {
      state: session.coordinator.getState(),
      transport: session.transport,
      local_only: session.localOnly,
    };
  }

  interrupt(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    session.adapter.interrupt();
    return true;
  }

  promoteSession(
    sessionId: string,
    target: ThoughtSpacePromotionTarget
  ): { draft: ThoughtSpacePromotionDraft; state: ThoughtSpaceState } | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    const nowMs = this.now();
    const draft = buildThoughtSpacePromotionDraft(session.coordinator.getState(), target, {
      locale: session.locale,
      nowMs,
    });
    session.coordinator.applyPatch({ type: 'open_artifact', artifact: draft.a2ui_artifact }, nowMs);
    session.adapter.updateContextSnapshot(session.coordinator.getSnapshot());
    return {
      draft,
      state: session.coordinator.getState(),
    };
  }

  private async runBackgroundWorkers(
    session: ManagedSession,
    userText: string,
    assistantText: string,
    turnId: string
  ): Promise<void> {
    const nowMs = this.now();
    const state = session.coordinator.getState();
    const gate = canApplyBackgroundBatch(state, nowMs);

    if (!gate.allowed) {
      session.coordinator.applyPatch(
        {
          type: 'upsert_background_task',
          task: {
            task_id: 'bg-extract',
            kind: 'concept_extract',
            status: 'throttled',
            label: 'Concept map',
          },
        },
        nowMs
      );
      return;
    }

    session.coordinator.applyPatch(
      {
        type: 'upsert_background_task',
        task: {
          task_id: 'bg-extract',
          kind: 'concept_extract',
          status: 'running',
          label: 'Concept map',
        },
      },
      nowMs
    );

    const conceptPatches = extractThoughtSpaceUpdates({
      state,
      userText,
      assistantText,
      turnId,
      maxNodes: gate.policy.maxNodesPerBatch,
    });

    const shelfPatches = gate.policy.allowAutoShelf
      ? await retrieveThoughtSpaceShelfItems({
          topic: userText,
          tenantSlug: session.tenantSlug,
          retrieveFn: this.options.retrieveKnowledge,
        })
      : [];

    const note: ThoughtBackgroundNote | undefined =
      shelfPatches.length > 0
        ? {
            note_id: `bg-shelf-${turnId}`,
            source: 'knowledge_retrieve',
            text: `Added ${shelfPatches.length} related knowledge item(s) to shelf.`,
          }
        : undefined;

    session.coordinator.submitBackgroundBatch(
      [
        ...conceptPatches,
        ...shelfPatches,
        {
          type: 'upsert_background_task',
          task: {
            task_id: 'bg-extract',
            kind: 'concept_extract',
            status: 'done',
            label: 'Concept map',
          },
        },
      ],
      note,
      this.now()
    );
  }

  private appendHistory(session: ManagedSession, entry: ThoughtSpaceTranscriptEntry): void {
    session.history.push(entry);
    while (session.history.length > MAX_HISTORY_ENTRIES) {
      session.history.shift();
    }
  }

  private evictIfFull(): void {
    if (this.sessions.size < this.maxSessions) return;
    let oldestId: string | null = null;
    let oldestAt = Infinity;
    for (const [id, session] of this.sessions.entries()) {
      if (session.createdAtMs < oldestAt) {
        oldestAt = session.createdAtMs;
        oldestId = id;
      }
    }
    if (oldestId) {
      const evicted = this.sessions.get(oldestId);
      evicted?.coordinator.dispose();
      void evicted?.adapter.disconnect();
      this.sessions.delete(oldestId);
    }
  }
}
