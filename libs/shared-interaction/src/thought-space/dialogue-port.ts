/**
 * Provider-neutral dialogue port and session coordinator for Shared Thought Space.
 *
 * Unifies Kyberion Native realtime voice (`realtime-voice-loop` / `voice-hub`)
 * and External Realtime APIs (such as Gemini Live) behind one contract so both
 * adapters receive Deixis snapshots and background notes identically.
 */

import {
  buildThoughtContextSnapshot,
  canApplyBackgroundBatch,
  DEFAULT_HOVER_DWELL_MS,
  evaluateHoverDwell,
  type BackgroundBatchGateResult,
  type PendingHoverObservation,
  type ThoughtContextSnapshot,
} from './deixis.js';
import type { ThoughtSpacePatch, ThoughtSpaceState } from './model.js';
import { applyThoughtSpacePatch, applyThoughtSpacePatches } from './reducer.js';

export const THOUGHT_DIALOGUE_TRANSPORT_KINDS = [
  'kyberion_native',
  'gemini_live',
  'external_realtime',
] as const;
export type ThoughtDialogueTransportKind = (typeof THOUGHT_DIALOGUE_TRANSPORT_KINDS)[number];

export const THOUGHT_DIALOGUE_CONNECTION_STATES = [
  'idle',
  'connecting',
  'listening',
  'thinking',
  'speaking',
  'closed',
] as const;
export type ThoughtDialogueConnectionState = (typeof THOUGHT_DIALOGUE_CONNECTION_STATES)[number];

export interface ThoughtDialogueCapabilities {
  transport: ThoughtDialogueTransportKind;
  full_duplex_audio: boolean;
  barge_in: boolean;
  supports_context_injection: boolean;
  supports_background_notes: boolean;
}

export interface ThoughtBackgroundNote {
  note_id: string;
  source: string;
  text: string;
  related_node_ids?: string[];
  urgency?: 'passive' | 'relevant';
}

export type ThoughtDialogueEvent =
  | { type: 'state_changed'; state: ThoughtDialogueConnectionState; at_ms: number }
  | { type: 'transcript_delta'; utterance_id: string; text: string; at_ms: number }
  | { type: 'transcript_final'; utterance_id: string; text: string; at_ms: number }
  | { type: 'assistant_text_delta'; text: string; at_ms: number }
  | { type: 'audio_output_delta'; pcm_base64: string; sample_rate_hz: number; at_ms: number }
  | { type: 'interrupted'; at_ms: number }
  | {
      type: 'highlight_cue';
      target_ids: string[];
      reason?: string;
      duration_ms?: number;
      at_ms: number;
    }
  | {
      type: 'open_artifact_cue';
      shelf_id?: string;
      artifact_id?: string;
      reason?: string;
      at_ms: number;
    }
  | { type: 'turn_completed'; at_ms: number }
  | { type: 'error'; code: string; message: string; at_ms: number };

export interface ThoughtDialoguePort {
  readonly capabilities: ThoughtDialogueCapabilities;
  connect(initialSnapshot: ThoughtContextSnapshot): Promise<void>;
  disconnect(): Promise<void>;
  sendAudioFrame(pcmBase64: string, sampleRateHz: number): void;
  sendTextTurn(text: string): Promise<void> | void;
  interrupt(): void;
  updateContextSnapshot(snapshot: ThoughtContextSnapshot): Promise<void> | void;
  injectBackgroundNote(note: ThoughtBackgroundNote): Promise<void> | void;
  onEvent(listener: (event: ThoughtDialogueEvent) => void): () => void;
}

export interface ThoughtSpaceCoordinatorOptions {
  initialState: ThoughtSpaceState;
  port?: ThoughtDialoguePort;
  hoverDwellMs?: number;
  onTranscriptFinal?: (event: {
    utterance_id: string;
    text: string;
    at_ms: number;
    snapshot: ThoughtContextSnapshot;
    gate: BackgroundBatchGateResult;
  }) => void;
}

/**
 * Pure in-memory orchestrator linking UI Deixis events, `ThoughtSpaceState`,
 * cognitive-load throttling, and a `ThoughtDialoguePort`.
 */
export class ThoughtSpaceSessionCoordinator {
  private state: ThoughtSpaceState;
  private readonly port?: ThoughtDialoguePort;
  private readonly hoverDwellMs: number;
  private readonly onTranscriptFinal?: ThoughtSpaceCoordinatorOptions['onTranscriptFinal'];
  private readonly listeners = new Set<(state: ThoughtSpaceState) => void>();
  private unsubscribePort: (() => void) | null = null;
  private pendingHover: PendingHoverObservation | null = null;

  constructor(options: ThoughtSpaceCoordinatorOptions) {
    this.state = options.initialState;
    this.port = options.port;
    this.hoverDwellMs = options.hoverDwellMs ?? DEFAULT_HOVER_DWELL_MS;
    this.onTranscriptFinal = options.onTranscriptFinal;
    if (this.port) {
      this.unsubscribePort = this.port.onEvent((event) => {
        this.handleDialogueEvent(event);
      });
    }
  }

  getState(): ThoughtSpaceState {
    return this.state;
  }

  getSnapshot(): ThoughtContextSnapshot {
    return buildThoughtContextSnapshot(this.state);
  }

  subscribe(listener: (state: ThoughtSpaceState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.unsubscribePort) {
      this.unsubscribePort();
      this.unsubscribePort = null;
    }
    this.listeners.clear();
  }

  applyPatch(patch: ThoughtSpacePatch, nowMs: number = Date.now()): ThoughtSpaceState {
    this.state = applyThoughtSpacePatch(this.state, patch, nowMs);
    this.emitState();
    return this.state;
  }

  applyPatches(
    patches: readonly ThoughtSpacePatch[],
    nowMs: number = Date.now()
  ): ThoughtSpaceState {
    if (patches.length === 0) return this.state;
    this.state = applyThoughtSpacePatches(this.state, patches, nowMs);
    this.emitState();
    return this.state;
  }

  /**
   * Track pointer hover; promotes to `hover_target` and updates the connected
   * dialogue port once the cursor dwells for `hoverDwellMs`.
   */
  observeHover(
    kind: NonNullable<ThoughtSpaceState['attention']['hover_target']>['kind'],
    id: string,
    nowMs: number = Date.now()
  ): ThoughtSpaceState {
    if (!this.pendingHover || this.pendingHover.kind !== kind || this.pendingHover.id !== id) {
      this.pendingHover = { kind, id, started_at_ms: nowMs };
    }
    const target = evaluateHoverDwell(this.pendingHover, nowMs, this.hoverDwellMs);
    if (!target) return this.state;

    const current = this.state.attention.hover_target;
    if (current && current.kind === target.kind && current.id === target.id) {
      return this.state;
    }

    const next = this.applyPatch({ type: 'set_hover_target', target }, nowMs);
    void this.port?.updateContextSnapshot(buildThoughtContextSnapshot(next));
    return next;
  }

  clearHover(nowMs: number = Date.now()): ThoughtSpaceState {
    this.pendingHover = null;
    if (!this.state.attention.hover_target) return this.state;
    const next = this.applyPatch({ type: 'set_hover_target', target: null }, nowMs);
    void this.port?.updateContextSnapshot(buildThoughtContextSnapshot(next));
    return next;
  }

  togglePin(nodeId: string, pinned?: boolean, nowMs: number = Date.now()): ThoughtSpaceState {
    const next = this.applyPatch({ type: 'toggle_pin_node', node_id: nodeId, pinned }, nowMs);
    void this.port?.updateContextSnapshot(buildThoughtContextSnapshot(next));
    return next;
  }

  /**
   * Apply a background worker update subject to attention-mode throttling,
   * optionally injecting a note into the active voice dialogue port.
   */
  submitBackgroundBatch(
    patches: readonly ThoughtSpacePatch[],
    note?: ThoughtBackgroundNote,
    nowMs: number = Date.now(),
    options: { userRequested?: boolean } = {}
  ): { applied: boolean; gate: BackgroundBatchGateResult } {
    const gate = canApplyBackgroundBatch(this.state, nowMs, options);
    if (!gate.allowed) {
      return { applied: false, gate };
    }

    const filteredPatches = this.filterPatchesByPolicy(
      patches,
      gate.policy.maxNodesPerBatch,
      gate.policy.allowAutoShelf || Boolean(options.userRequested)
    );
    if (filteredPatches.length > 0) {
      this.applyPatches(
        [...filteredPatches, { type: 'record_background_batch', at_ms: nowMs }],
        nowMs
      );
      void this.port?.updateContextSnapshot(buildThoughtContextSnapshot(this.state));
    }

    if (note) {
      void this.port?.injectBackgroundNote(note);
    }

    return { applied: true, gate };
  }

  private filterPatchesByPolicy(
    patches: readonly ThoughtSpacePatch[],
    maxNodesPerBatch: number,
    allowShelf: boolean
  ): ThoughtSpacePatch[] {
    let nodeCount = 0;
    const accepted: ThoughtSpacePatch[] = [];
    for (const patch of patches) {
      if (patch.type === 'upsert_node') {
        if (nodeCount >= maxNodesPerBatch) continue;
        nodeCount += 1;
      } else if (patch.type === 'upsert_shelf_item' && !allowShelf) {
        continue;
      }
      accepted.push(patch);
    }
    return accepted;
  }

  private handleDialogueEvent(event: ThoughtDialogueEvent): void {
    switch (event.type) {
      case 'highlight_cue':
        this.applyPatch(
          {
            type: 'highlight_nodes',
            node_ids: event.target_ids,
            duration_ms: event.duration_ms,
          },
          event.at_ms
        );
        return;

      case 'open_artifact_cue':
        this.handleOpenArtifactCue(event);
        return;

      case 'transcript_final': {
        if (!this.onTranscriptFinal) return;
        const gate = canApplyBackgroundBatch(this.state, event.at_ms);
        this.onTranscriptFinal({
          utterance_id: event.utterance_id,
          text: event.text,
          at_ms: event.at_ms,
          snapshot: buildThoughtContextSnapshot(this.state),
          gate,
        });
        return;
      }

      default:
        return;
    }
  }

  private handleOpenArtifactCue(
    event: Extract<ThoughtDialogueEvent, { type: 'open_artifact_cue' }>
  ): void {
    if (event.shelf_id) {
      const shelfItem = this.state.shelf.find((item) => item.id === event.shelf_id);
      if (!shelfItem) return;
      this.applyPatch(
        {
          type: 'open_artifact',
          artifact: {
            id: event.artifact_id ?? `preview:${shelfItem.id}`,
            kind: shelfItem.kind === 'media' ? 'media' : 'shelf_preview',
            title: shelfItem.title,
            shelf_id: shelfItem.id,
          },
        },
        event.at_ms
      );
      return;
    }
    if (event.artifact_id) {
      const existing = this.state.opened_artifacts.find((a) => a.id === event.artifact_id);
      if (existing) {
        this.applyPatch({ type: 'open_artifact', artifact: existing }, event.at_ms);
      }
    }
  }

  private emitState(): void {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }
}
