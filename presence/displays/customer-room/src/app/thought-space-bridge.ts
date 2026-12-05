/**
 * Browser-safe, toolless Shared Thought Space bridge for customer-room (Phase B-1).
 *
 * Strictly projects only customer-visible agenda entries, current drafts, and
 * agenda attachments (never internal knowledge or cross-tenant records) into the
 * shared vanilla Thought Space canvas (`/js/ui/thought-space.js`).
 */

import { type Draft, type ViewAttachment, type ViewEntry, type ViewOpen } from './model.js';

export type CustomerThoughtViewMode = 'board' | 'graph' | 'mindmap' | 'outline';
export type CustomerAttentionMode = 'calm' | 'balanced' | 'active';

export interface CustomerThoughtHoverTarget {
  kind: 'node' | 'shelf' | 'artifact';
  id: string;
  since_ms: number;
}

export interface CustomerOpenedArtifact {
  id: string;
  kind: 'a2ui' | 'shelf_preview' | 'media';
  title: string;
  a2ui_messages?: Record<string, unknown>[];
  shelf_id?: string;
  media_url?: string;
  media_alt?: string;
  caption?: string;
  pinned: boolean;
}

export interface CustomerThoughtSpaceState {
  version: '1.0.0';
  session_id: string;
  revision: number;
  created_at: string;
  updated_at: string;
  scope: {
    surface: 'customer-room';
    agenda_id?: string;
  };
  running_summary: {
    title: string;
    bullets: string[];
    updated_at: string;
  };
  nodes: Array<{
    id: string;
    label: string;
    summary?: string;
    cluster_id?: string;
    kind: 'agenda_item';
    pinned: boolean;
    source_turn_ids: string[];
    highlight_until_ms?: number;
  }>;
  clusters: Array<{ id: string; title: string; order: number }>;
  edges: Array<{ from: string; to: string; relation: 'detail_of' }>;
  shelf: Array<{
    id: string;
    title: string;
    snippet: string;
    kind: 'agenda_attachment';
    source_ref: string;
    provenance_tier: 'confidential';
    opened: boolean;
  }>;
  opened_artifacts: CustomerOpenedArtifact[];
  attention: {
    hover_target?: CustomerThoughtHoverTarget;
    pinned_ids: string[];
    active_view: CustomerThoughtViewMode;
    attention_mode: CustomerAttentionMode;
  };
  background_tasks: [];
}

export interface CustomerThoughtSpaceProjectionInput {
  view: ViewOpen;
  drafts: ReadonlyMap<string, Draft>;
  focusEntryId: string | null;
  pinnedIds: readonly string[];
  activeView: CustomerThoughtViewMode;
  attentionMode: CustomerAttentionMode;
  hoverTarget: CustomerThoughtHoverTarget | null;
  openedArtifacts: readonly CustomerOpenedArtifact[];
  labels: {
    answered: string;
  };
  nowMs?: number;
}

function describeDraftText(entry: ViewEntry, draft: Draft | undefined): string | null {
  if (!draft) return null;
  if (draft.choice === 'option' && typeof draft.optionIndex === 'number') {
    return entry.options[draft.optionIndex]?.label ?? null;
  }
  if (draft.ranking.length > 0) {
    return (
      draft.ranking
        .map((idx) => entry.options[idx]?.label)
        .filter((v): v is string => Boolean(v))
        .join(' > ') || null
    );
  }
  if (draft.text.trim().length > 0) {
    return draft.text.trim().slice(0, 80);
  }
  if (
    draft.choice === 'approve' ||
    draft.choice === 'request_changes' ||
    draft.choice === 'reject' ||
    draft.choice === 'keep'
  ) {
    return draft.choice;
  }
  return null;
}

function summarizeEntryForCard(
  entry: ViewEntry,
  draft: Draft | undefined,
  answeredLabel: string
): string {
  const draftText = describeDraftText(entry, draft);
  if (draftText) {
    return `${answeredLabel}: ${draftText}`;
  }
  if (entry.options.length > 0) {
    return entry.options.map((o) => o.label).join(' / ');
  }
  return entry.background ?? '';
}

/**
 * Project customer-visible agenda items + attachments into `ThoughtSpaceState`.
 */
export function buildCustomerThoughtSpaceState(
  input: CustomerThoughtSpaceProjectionInput
): CustomerThoughtSpaceState {
  const nowMs = input.nowMs ?? Date.now();
  const iso = new Date(nowMs).toISOString();
  const pinnedSet = new Set(input.pinnedIds);
  const openedShelfIds = new Set(
    input.openedArtifacts.map((a) => a.shelf_id).filter((id): id is string => Boolean(id))
  );

  const nodes = input.view.entries.map((entry) => ({
    id: entry.entry_id,
    label: entry.question,
    summary: summarizeEntryForCard(entry, input.drafts.get(entry.entry_id), input.labels.answered),
    cluster_id: entry.kind,
    kind: 'agenda_item' as const,
    pinned: pinnedSet.has(entry.entry_id),
    source_turn_ids: [],
    ...(input.focusEntryId === entry.entry_id ? { highlight_until_ms: nowMs + 60_000 } : {}),
  }));

  const clusterKinds: string[] = [];
  for (const entry of input.view.entries) {
    if (!clusterKinds.includes(entry.kind)) clusterKinds.push(entry.kind);
  }
  const clusters = clusterKinds.map((kind, order) => ({
    id: kind,
    title: kind,
    order,
  }));

  const shelf: CustomerThoughtSpaceState['shelf'] = [];
  for (const entry of input.view.entries) {
    for (const att of entry.attachments ?? []) {
      const shelfId = `att-${att.id}`;
      shelf.push({
        id: shelfId,
        title: att.name,
        snippet: entry.question,
        kind: 'agenda_attachment',
        source_ref: att.id,
        provenance_tier: 'confidential',
        opened: openedShelfIds.has(shelfId),
      });
    }
  }

  const bullets: string[] = [];
  if (input.view.agenda.objective?.statement) {
    bullets.push(input.view.agenda.objective.statement);
  }
  for (const entry of input.view.entries) {
    const draft = input.drafts.get(entry.entry_id);
    const draftText = describeDraftText(entry, draft);
    if (draftText) {
      bullets.push(`${entry.question} -> ${draftText}`);
    }
  }

  return {
    version: '1.0.0',
    session_id: 'ts-customer-room',
    revision: nodes.length,
    created_at: iso,
    updated_at: iso,
    scope: { surface: 'customer-room' },
    running_summary: {
      title: input.view.agenda.title,
      bullets: bullets.slice(0, 6),
      updated_at: iso,
    },
    nodes,
    clusters,
    edges: [],
    shelf,
    opened_artifacts: [...input.openedArtifacts],
    attention: {
      ...(input.hoverTarget ? { hover_target: input.hoverTarget } : {}),
      pinned_ids: [...pinnedSet],
      active_view: input.activeView,
      attention_mode: input.attentionMode,
    },
    background_tasks: [],
  };
}

/**
 * Build a customer-visible `ui:table` comparison artifact across agenda options
 * and current draft choices.
 */
export function buildCustomerComparisonArtifact(
  view: ViewOpen,
  drafts: ReadonlyMap<string, Draft>,
  title: string,
  nowMs: number = Date.now(),
  columns?: { topic?: string; options?: string; draft?: string }
): CustomerOpenedArtifact {
  let answeredCount = 0;
  const rows = view.entries.map((entry) => {
    const draft = drafts.get(entry.entry_id);
    const resolved = describeDraftText(entry, draft);
    if (resolved) answeredCount += 1;
    const optionSummary =
      entry.options.length > 0
        ? entry.options
            .map((o) => {
              const imp = o.impact?.schedule || o.impact?.cost || o.impact?.scope;
              return imp ? `${o.label} (${imp})` : o.label;
            })
            .join(' / ')
        : '-';
    return {
      question: entry.question,
      options: optionSummary,
      draft: resolved ?? '-',
    };
  });
  const remainingCount = Math.max(0, view.entries.length - answeredCount);
  return {
    id: `cr-compare-${nowMs}`,
    kind: 'a2ui',
    title,
    pinned: false,
    a2ui_messages: [
      {
        id: `cr-tbl-${nowMs}`,
        type: 'ui:table',
        props: {
          columns: [
            { key: 'question', label: columns?.topic ?? 'Topic' },
            { key: 'options', label: columns?.options ?? 'Options' },
            { key: 'draft', label: columns?.draft ?? 'Draft' },
          ],
          rows,
        },
      },
      {
        id: `cr-donut-${nowMs}`,
        type: 'ui:donut',
        props: {
          title,
          segments: [
            { label: columns?.draft ?? 'Draft', value: Math.max(0, answeredCount) },
            { label: columns?.options ?? 'Options', value: Math.max(0, remainingCount) },
          ],
        },
      },
    ],
  };
}

export interface CustomerThoughtBoardHandle {
  refresh(): void;
  openComparison(): void;
  dispose(): void;
}

interface VanillaCanvasModule {
  mountThoughtSpaceCanvas(
    container: HTMLElement,
    options: Record<string, unknown>
  ): {
    update(state: CustomerThoughtSpaceState, nowMs?: number): void;
    dispose(): void;
  };
}

function loadThoughtSpaceUi(): Promise<VanillaCanvasModule> {
  const path = '/js/ui/thought-space.js';
  return import(path) as Promise<VanillaCanvasModule>;
}

/**
 * Mount the shared vanilla Thought Space canvas inside `customer-room`'s right pane.
 */
export function mountCustomerThoughtBoard(
  host: HTMLElement,
  options: {
    view: ViewOpen;
    drafts: ReadonlyMap<string, Draft>;
    locale: 'ja' | 'en';
    uiMessages?: Record<string, string>;
    resolveAttachmentUrl?: (attachment: ViewAttachment) => Promise<string | null>;
    getFocusEntryId: () => string | null;
    onFocusEntry: (entryId: string | null) => void;
    onPointingTopic: (topic: string | null) => void;
    labels: {
      answered: string;
      compareTitle: string;
      columns?: { topic?: string; options?: string; draft?: string };
    };
  }
): CustomerThoughtBoardHandle {
  let disposed = false;
  let activeView: CustomerThoughtViewMode = 'board';
  let attentionMode: CustomerAttentionMode = 'balanced';
  let hoverTarget: CustomerThoughtHoverTarget | null = null;
  const pinnedIds: string[] = [];
  const openedArtifacts: CustomerOpenedArtifact[] = [];
  let controller: { update(state: CustomerThoughtSpaceState): void; dispose(): void } | null = null;

  const project = (): CustomerThoughtSpaceState =>
    buildCustomerThoughtSpaceState({
      view: options.view,
      drafts: options.drafts,
      focusEntryId: options.getFocusEntryId(),
      pinnedIds,
      activeView,
      attentionMode,
      hoverTarget,
      openedArtifacts,
      labels: { answered: options.labels.answered },
    });

  const fallbackPinnedTopic = (): string | null => {
    const pinnedId = pinnedIds[0];
    if (!pinnedId) return null;
    return options.view.entries.find((e) => e.entry_id === pinnedId)?.question ?? null;
  };

  void loadThoughtSpaceUi()
    .then((mod) => {
      if (disposed) return;
      controller = mod.mountThoughtSpaceCanvas(host, {
        initialState: project(),
        messages: options.uiMessages,
        locale: options.locale,
        onHoverConfirm: (target: CustomerThoughtHoverTarget) => {
          hoverTarget = target;
          if (target.kind === 'node') {
            const entry = options.view.entries.find((e) => e.entry_id === target.id);
            options.onFocusEntry(target.id);
            options.onPointingTopic(entry?.question ?? null);
          }
          controller?.update(project());
        },
        onHoverEnd: () => {
          hoverTarget = null;
          options.onPointingTopic(fallbackPinnedTopic());
          controller?.update(project());
        },
        onTogglePin: (nodeId: string) => {
          const idx = pinnedIds.indexOf(nodeId);
          if (idx >= 0) pinnedIds.splice(idx, 1);
          else pinnedIds.push(nodeId);
          const entry = options.view.entries.find((e) => e.entry_id === nodeId);
          options.onFocusEntry(nodeId);
          options.onPointingTopic(idx < 0 ? (entry?.question ?? null) : fallbackPinnedTopic());
          controller?.update(project());
        },
        onSwitchView: (nextView: CustomerThoughtViewMode) => {
          activeView = nextView;
          controller?.update(project());
        },
        onSwitchAttentionMode: (nextMode: CustomerAttentionMode) => {
          attentionMode = nextMode;
          controller?.update(project());
        },
        onOpenShelf: (shelfId: string) => {
          const currentState = project();
          const item = currentState.shelf.find((s) => s.id === shelfId);
          if (!item || openedArtifacts.some((a) => a.shelf_id === shelfId)) return;
          const matchedEntry = options.view.entries.find((e) =>
            (e.attachments ?? []).some((att) => `att-${att.id}` === shelfId)
          );
          const matchedAtt = matchedEntry?.attachments?.find((att) => `att-${att.id}` === shelfId);
          const pushPreview = (mediaUrl: string | null) => {
            if (disposed || openedArtifacts.some((a) => a.shelf_id === shelfId)) return;
            openedArtifacts.push(
              mediaUrl
                ? {
                    id: `preview:${shelfId}`,
                    kind: 'media',
                    title: item.title,
                    shelf_id: shelfId,
                    media_url: mediaUrl,
                    media_alt: item.title,
                    caption: item.snippet,
                    pinned: false,
                  }
                : {
                    id: `preview:${shelfId}`,
                    kind: 'shelf_preview',
                    title: item.title,
                    shelf_id: shelfId,
                    pinned: false,
                  }
            );
            controller?.update(project());
          };
          if (matchedAtt && options.resolveAttachmentUrl) {
            void options
              .resolveAttachmentUrl(matchedAtt)
              .then(pushPreview, () => pushPreview(null));
          } else {
            pushPreview(null);
          }
        },
        onCloseArtifact: (artifactId: string) => {
          const idx = openedArtifacts.findIndex((a) => a.id === artifactId);
          if (idx >= 0) openedArtifacts.splice(idx, 1);
          controller?.update(project());
        },
      });
    })
    .catch(() => {
      /* optional board enhancement never blocks hearing sheet */
    });

  return {
    refresh() {
      controller?.update(project());
    },
    openComparison() {
      const artifact = buildCustomerComparisonArtifact(
        options.view,
        options.drafts,
        options.labels.compareTitle,
        Date.now(),
        options.labels.columns
      );
      const existingIdx = openedArtifacts.findIndex((a) => a.kind === 'a2ui');
      if (existingIdx >= 0) openedArtifacts.splice(existingIdx, 1, artifact);
      else openedArtifacts.push(artifact);
      controller?.update(project());
    },
    dispose() {
      disposed = true;
      controller?.dispose();
      controller = null;
    },
  };
}
