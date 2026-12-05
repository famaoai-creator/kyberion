import { describe, expect, it, vi } from 'vitest';
import { createAjv, readJson } from '@agent/core/foundation';
import { pathResolver } from '@agent/core/path-resolver';
import {
  applyThoughtSpacePatch,
  applyThoughtSpacePatches,
  buildThoughtContextSnapshot,
  canApplyBackgroundBatch,
  createThoughtSpaceState,
  evaluateHoverDwell,
  formatThoughtContextInstruction,
  THOUGHT_SPACE_LIMITS,
  ThoughtSpaceSessionCoordinator,
  type ThoughtBackgroundNote,
  type ThoughtContextSnapshot,
  type ThoughtDialogueEvent,
  type ThoughtDialoguePort,
  type ThoughtSpacePatch,
} from './index.js';

function createFakeDialoguePort() {
  const listeners = new Set<(event: ThoughtDialogueEvent) => void>();
  const snapshots: ThoughtContextSnapshot[] = [];
  const notes: ThoughtBackgroundNote[] = [];

  const port: ThoughtDialoguePort = {
    capabilities: {
      transport: 'kyberion_native',
      full_duplex_audio: true,
      barge_in: true,
      supports_context_injection: true,
      supports_background_notes: true,
    },
    connect: vi.fn(async (initialSnapshot: ThoughtContextSnapshot) => {
      snapshots.push(initialSnapshot);
    }),
    disconnect: vi.fn(async () => {}),
    sendAudioFrame: vi.fn(),
    sendTextTurn: vi.fn(async () => {}),
    interrupt: vi.fn(),
    updateContextSnapshot: vi.fn((snapshot: ThoughtContextSnapshot) => {
      snapshots.push(snapshot);
    }),
    injectBackgroundNote: vi.fn((note: ThoughtBackgroundNote) => {
      notes.push(note);
    }),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    port,
    snapshots,
    notes,
    emit(event: ThoughtDialogueEvent) {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

describe('Shared Thought Space (Phase C-1)', () => {
  it('validates initial and populated state against thought-space-state.schema.json', () => {
    const schemaPath = pathResolver.knowledge('product/schemas/thought-space-state.schema.json');
    const schema = readJson<Record<string, unknown>>(schemaPath);
    const ajv = createAjv();
    const validate = ajv.compile(schema);

    const initial = createThoughtSpaceState({
      session_id: 'ts-demo-001',
      scope: {
        surface: 'presence-studio',
        tenant_slug: 'default',
        project_id: 'PRJ-01',
      },
      title: 'Architecture alignment',
      now_ms: 1_700_000_000_000,
    });
    expect(validate(initial)).toBe(true);

    const populated = applyThoughtSpacePatches(
      initial,
      [
        {
          type: 'upsert_cluster',
          cluster: { id: 'c1', title: 'Voice pipeline', order: 0 },
        },
        {
          type: 'upsert_node',
          node: {
            id: 'n1',
            label: 'Dual audio adapters',
            summary: 'Support both Kyberion Native and Gemini Live',
            cluster_id: 'c1',
            kind: 'decision',
            position: { x: 120, y: 80 },
            source_turn_ids: ['t1'],
          },
        },
        {
          type: 'upsert_shelf_item',
          item: {
            id: 's1',
            title: 'Realtime Voice Loop',
            snippet: 'Full-duplex microphone turn segmenter with two-stage barge-in',
            kind: 'knowledge',
            source_ref: 'libs/shared-voice/src/realtime-voice-loop.ts',
            provenance_tier: 'public',
          },
        },
        {
          type: 'open_artifact',
          artifact: {
            id: 'art-1',
            kind: 'a2ui',
            title: 'Adapter comparison',
            a2ui_messages: [{ id: 'tbl-1', component: 'ui:table' }],
          },
        },
        {
          type: 'upsert_background_task',
          task: {
            task_id: 'bg-1',
            kind: 'knowledge_retrieve',
            status: 'done',
            label: 'Indexed voice modules',
          },
        },
      ],
      1_700_000_005_000
    );

    expect(validate(populated)).toBe(true);
    expect(validate({ ...populated, unexpected_field: true })).toBe(false);
    expect(validate({ ...populated, session_id: 'bad-id' })).toBe(false);
  });

  it('preserves layout positions, pins, and Quiet Shelf invariants across updates', () => {
    let state = createThoughtSpaceState({
      session_id: 'ts-stability-1',
      scope: { surface: 'presence-studio' },
      now_ms: 1000,
    });

    state = applyThoughtSpacePatch(
      state,
      {
        type: 'upsert_node',
        node: {
          id: 'n1',
          label: 'Initial title',
          kind: 'topic',
          position: { x: 240, y: 160 },
          pinned: true,
          source_turn_ids: ['t1'],
        },
      },
      2000
    );

    state = applyThoughtSpacePatch(
      state,
      {
        type: 'upsert_node',
        node: {
          id: 'n1',
          label: 'Refined title',
          kind: 'requirement',
          source_turn_ids: ['t2'],
        },
      },
      3000
    );

    expect(state.nodes[0]?.position).toEqual({ x: 240, y: 160 });
    expect(state.nodes[0]?.pinned).toBe(true);
    expect(state.nodes[0]?.source_turn_ids).toEqual(['t1', 't2']);
    expect(state.attention.pinned_ids).toEqual(['n1']);

    // Quiet Shelf: background additions never auto-open; explicit open updates `opened`.
    state = applyThoughtSpacePatch(
      state,
      {
        type: 'upsert_shelf_item',
        item: {
          id: 's1',
          title: 'Hearing Model',
          snippet: 'Canonical hearing spec',
          kind: 'knowledge',
          source_ref: 'knowledge/product/architecture/hearing-model.md',
          provenance_tier: 'public',
        },
      },
      4000
    );
    expect(state.shelf[0]?.opened).toBe(false);
    expect(state.opened_artifacts).toHaveLength(0);

    state = applyThoughtSpacePatch(
      state,
      {
        type: 'open_artifact',
        artifact: {
          id: 'art-s1',
          kind: 'shelf_preview',
          title: 'Hearing Model',
          shelf_id: 's1',
        },
      },
      5000
    );
    expect(state.shelf[0]?.opened).toBe(true);
    expect(state.opened_artifacts).toHaveLength(1);
  });

  it('evicts oldest unpinned nodes first when node limit is reached', () => {
    let state = createThoughtSpaceState({
      session_id: 'ts-cap-001',
      scope: { surface: 'customer-room', tenant_slug: 'default', agenda_id: 'agd-1' },
      now_ms: 1000,
    });

    const patches: ThoughtSpacePatch[] = [];
    for (let i = 0; i < THOUGHT_SPACE_LIMITS.maxNodes + 5; i += 1) {
      patches.push({
        type: 'upsert_node',
        node: {
          id: `n-${i}`,
          label: `Node ${i}`,
          kind: 'topic',
          pinned: i === 0,
        },
      });
    }
    state = applyThoughtSpacePatches(state, patches, 2000);
    expect(state.nodes).toHaveLength(THOUGHT_SPACE_LIMITS.maxNodes);
    expect(state.nodes.some((n) => n.id === 'n-0' && n.pinned)).toBe(true);
    expect(state.nodes.some((n) => n.id === 'n-1')).toBe(false);
  });

  it('enforces hover dwell threshold, attention mode gating, and context snapshot formatting', () => {
    expect(evaluateHoverDwell({ kind: 'node', id: 'n1', started_at_ms: 1000 }, 1399)).toBeNull();
    expect(evaluateHoverDwell({ kind: 'node', id: 'n1', started_at_ms: 1000 }, 1400)).toEqual({
      kind: 'node',
      id: 'n1',
      since_ms: 1000,
    });

    let state = createThoughtSpaceState({
      session_id: 'ts-deixis-1',
      scope: { surface: 'presence-studio' },
      attention_mode: 'calm',
      now_ms: 1000,
    });

    expect(canApplyBackgroundBatch(state, 5000)).toMatchObject({
      allowed: false,
      reason: 'calm_mode_paused',
    });
    expect(canApplyBackgroundBatch(state, 5000, { userRequested: true }).allowed).toBe(true);

    state = applyThoughtSpacePatches(
      state,
      [
        { type: 'set_attention_mode', mode: 'balanced' },
        { type: 'record_background_batch', at_ms: 10_000 },
      ],
      10_000
    );
    expect(canApplyBackgroundBatch(state, 12_000)).toMatchObject({
      allowed: false,
      reason: 'cooldown_active',
      retryAfterMs: 2000,
    });
    expect(canApplyBackgroundBatch(state, 14_000).allowed).toBe(true);

    state = applyThoughtSpacePatches(
      state,
      [
        {
          type: 'upsert_node',
          node: {
            id: 'n1',
            label: 'Decision Latency',
            summary: '< 800ms E2E',
            kind: 'requirement',
            pinned: true,
          },
        },
        {
          type: 'upsert_shelf_item',
          item: {
            id: 's1',
            title: 'Voice Profile Spec',
            snippet: 'Personal voice engine config',
            kind: 'knowledge',
            source_ref: 'knowledge/product/architecture/voice.md',
            provenance_tier: 'public',
          },
        },
        {
          type: 'set_hover_target',
          target: { kind: 'shelf', id: 's1', since_ms: 14_500 },
        },
      ],
      15_000
    );

    const snapshot = buildThoughtContextSnapshot(state);
    const formatted = formatThoughtContextInstruction(snapshot);
    expect(formatted).toContain('Pointing at (shelf s1): Voice Profile Spec');
    expect(formatted).toContain('Pinned: n1:Decision Latency');
    expect(formatted).toContain('Shelf references: s1:Voice Profile Spec');
  });

  it('coordinates Deixis updates, dialogue cues, and throttled background batches', () => {
    const fake = createFakeDialoguePort();
    const onTranscriptFinal = vi.fn();

    const initial = createThoughtSpaceState({
      session_id: 'ts-coord-1',
      scope: { surface: 'presence-studio', project_id: 'PRJ-X' },
      now_ms: 1000,
    });

    const coordinator = new ThoughtSpaceSessionCoordinator({
      initialState: initial,
      port: fake.port,
      hoverDwellMs: 400,
      onTranscriptFinal,
    });

    coordinator.applyPatches(
      [
        { type: 'upsert_node', node: { id: 'n1', label: 'Barge-in policy', kind: 'topic' } },
        {
          type: 'upsert_shelf_item',
          item: {
            id: 's1',
            title: 'Two-stage barge-in',
            snippet: 'Pauses TTS pending streaming STT confirmation',
            kind: 'knowledge',
            source_ref: 'libs/shared-voice/src/two-stage-barge-in.ts',
            provenance_tier: 'public',
          },
        },
      ],
      1100
    );

    // Before dwell threshold: no hover promotion or context push.
    coordinator.observeHover('node', 'n1', 2000);
    coordinator.observeHover('node', 'n1', 2399);
    expect(fake.snapshots).toHaveLength(0);

    // At 400ms dwell: promoted and pushed to DialoguePort.
    coordinator.observeHover('node', 'n1', 2400);
    expect(fake.snapshots).toHaveLength(1);
    expect(fake.snapshots[0]?.hover_focus).toEqual({
      kind: 'node',
      id: 'n1',
      title: 'Barge-in policy',
      detail: undefined,
    });

    // Pinning updates snapshot immediately.
    coordinator.togglePin('n1', true, 2500);
    expect(fake.snapshots).toHaveLength(2);
    expect(fake.snapshots[1]?.pinned_nodes.map((n) => n.id)).toEqual(['n1']);

    // Voice dialogue cues mutate state accordingly.
    fake.emit({
      type: 'highlight_cue',
      target_ids: ['n1'],
      duration_ms: 3000,
      at_ms: 2600,
    });
    expect(coordinator.getState().nodes[0]?.highlight_until_ms).toBe(5600);

    fake.emit({
      type: 'open_artifact_cue',
      shelf_id: 's1',
      at_ms: 2700,
    });
    expect(coordinator.getState().opened_artifacts[0]?.shelf_id).toBe('s1');
    expect(coordinator.getState().shelf[0]?.opened).toBe(true);

    // Transcript final notifies background orchestrator hook.
    fake.emit({
      type: 'transcript_final',
      utterance_id: 'u1',
      text: 'Can we compare both voice modes?',
      at_ms: 2800,
    });
    expect(onTranscriptFinal).toHaveBeenCalledTimes(1);
    expect(onTranscriptFinal.mock.calls[0]?.[0]?.gate.allowed).toBe(true);

    // Background batch enforces per-batch node cap and injects background note.
    const batchResult = coordinator.submitBackgroundBatch(
      [
        { type: 'upsert_node', node: { id: 'b1', label: 'N1', kind: 'topic' } },
        { type: 'upsert_node', node: { id: 'b2', label: 'N2', kind: 'topic' } },
        { type: 'upsert_node', node: { id: 'b3', label: 'N3', kind: 'topic' } },
        { type: 'upsert_node', node: { id: 'b4', label: 'N4', kind: 'topic' } },
        { type: 'upsert_node', node: { id: 'b5', label: 'N5', kind: 'topic' } },
      ],
      { note_id: 'note-1', source: 'visual_synthesizer', text: 'Comparison table ready.' },
      3000
    );
    expect(batchResult.applied).toBe(true);
    // Initial node n1 + balanced maxNodesPerBatch (4) = 5 total nodes (b5 throttled).
    expect(coordinator.getState().nodes).toHaveLength(5);
    expect(fake.notes).toHaveLength(1);
    expect(fake.notes[0]?.note_id).toBe('note-1');

    // Immediate second batch within cooldown is blocked.
    const blockedResult = coordinator.submitBackgroundBatch(
      [{ type: 'upsert_node', node: { id: 'b6', label: 'N6', kind: 'topic' } }],
      undefined,
      4000
    );
    expect(blockedResult.applied).toBe(false);
    expect(blockedResult.gate.reason).toBe('cooldown_active');

    coordinator.dispose();
  });
});
