import { describe, expect, it, vi } from 'vitest';
import { getUiMessageBundle } from '@agent/core';
import {
  applyThoughtSpacePatches,
  createThoughtSpaceState,
  type ThoughtSpaceState,
} from '@agent/shared-interaction';
import { groupNodesByCluster, layoutGraphView, layoutMindmapView } from './thought-space-layout.js';
import { mountThoughtSpaceCanvas } from './thought-space.js';
import { MiniDocument } from './mini-dom.test-support.js';

const EN = getUiMessageBundle('en');
const JA = getUiMessageBundle('ja');

function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map<number, { cb: () => void; runAt: number }>();
  let clock = 1000;
  return {
    now: () => clock,
    timers: {
      setTimeout: (cb: () => void, ms: number) => {
        const id = nextId++;
        tasks.set(id, { cb, runAt: clock + ms });
        return id;
      },
      clearTimeout: (handle: unknown) => {
        tasks.delete(handle as number);
      },
    },
    advance(ms: number) {
      clock += ms;
      for (const [id, entry] of [...tasks.entries()]) {
        if (entry.runAt <= clock) {
          tasks.delete(id);
          entry.cb();
        }
      }
    },
  };
}

function sampleState(): ThoughtSpaceState {
  const base = createThoughtSpaceState({
    session_id: 'ts-ui-1',
    scope: { surface: 'presence-studio', tenant_slug: 'default', project_id: 'PRJ-UI' },
    title: 'Voice grounding design',
    now_ms: 1000,
  });
  return applyThoughtSpacePatches(
    base,
    [
      {
        type: 'set_running_summary',
        title: 'Voice grounding design',
        bullets: ['Unify Kyberion Native and Gemini Live', 'Prevent information overload'],
      },
      { type: 'upsert_cluster', cluster: { id: 'c1', title: 'Voice Transports', order: 0 } },
      {
        type: 'upsert_node',
        node: {
          id: 'n1',
          label: 'Kyberion Native Loop',
          summary: 'Runs in-process VAD and streaming STT',
          cluster_id: 'c1',
          kind: 'requirement',
          pinned: true,
          position: { x: 40, y: 50 },
        },
      },
      {
        type: 'upsert_node',
        node: {
          id: 'n2',
          label: 'Gemini Live Relay',
          kind: 'topic',
          cluster_id: 'c1',
        },
      },
      {
        type: 'upsert_node',
        node: {
          id: 'n3',
          label: 'Open question',
          kind: 'question',
        },
      },
      {
        type: 'upsert_edge',
        edge: { from: 'n1', to: 'n2', relation: 'contrasts' },
      },
      {
        type: 'upsert_shelf_item',
        item: {
          id: 's1',
          title: 'Voice Architecture Note',
          snippet: 'Compares loopback vs cloud audio latency',
          kind: 'knowledge',
          source_ref: 'knowledge/product/architecture/voice.md',
          provenance_tier: 'public',
        },
      },
      {
        type: 'open_artifact',
        artifact: {
          id: 'art-1',
          kind: 'a2ui',
          title: 'Transport Matrix',
          a2ui_messages: [
            {
              id: 'tbl-1',
              type: 'ui:table',
              props: {
                columns: [
                  { key: 'mode', label: 'Mode' },
                  { key: 'privacy', label: 'Privacy' },
                ],
                rows: [{ mode: 'Kyberion Native', privacy: 'Local/Tenant' }],
              },
            },
          ],
        },
      },
      {
        type: 'upsert_background_task',
        task: {
          task_id: 'bg-1',
          kind: 'knowledge_retrieve',
          status: 'running',
          label: 'Searching related notes',
        },
      },
    ],
    2000
  );
}

describe('Shared Thought Space pure layout & vanilla canvas (Phase C-3)', () => {
  it('groups clusters with pinned nodes first and preserves explicit coordinates', () => {
    const state = sampleState();
    const groups = groupNodesByCluster(state.nodes, state.clusters);
    expect(groups).toHaveLength(2);
    expect(groups[0]?.id).toBe('c1');
    expect(groups[0]?.nodes.map((n) => n.id)).toEqual(['n1', 'n2']);
    expect(groups[1]?.id).toBeNull();
    expect(groups[1]?.nodes.map((n) => n.id)).toEqual(['n3']);

    const graph = layoutGraphView(state.nodes, state.edges);
    expect(graph.nodes[0]).toMatchObject({ id: 'n1', x: 40, y: 50 });
    expect(graph.edges).toHaveLength(1);

    const mindmap = layoutMindmapView(state.nodes, state.clusters, { rootTitle: 'Root' });
    expect(mindmap.root.title).toBe('Root');
    expect(mindmap.branches).toHaveLength(2);
    expect(mindmap.leaves).toHaveLength(3);
    expect(mindmap.paths).toHaveLength(5);
  });

  it('renders all 4 views safely and syncs Japanese vocabulary', () => {
    const doc = new MiniDocument();
    const host = doc.createElement('div');
    const state = sampleState();

    const controller = mountThoughtSpaceCanvas(host as unknown as Element, {
      document: doc as unknown as Document,
      initialState: state,
      bundle: EN,
      locale: 'en',
    });

    // Board view + running summary + A2UI table + Quiet Shelf + background footer.
    expect(host.queryAll('.kb-thought-space__cluster')).toHaveLength(2);
    expect(host.queryAll('.kb-thought-space__card')).toHaveLength(3);
    expect(host.query('.kb-table')).not.toBeNull();
    expect(host.queryAll('.kb-thought-space__shelf-item')).toHaveLength(1);
    expect(host.query('.kb-thought-space__footer')?.textContent).toContain(
      'Searching related notes'
    );

    // Graph view (SVG lines + node groups)
    controller.update(
      applyThoughtSpacePatches(state, [{ type: 'set_active_view', view: 'graph' }])
    );
    expect(host.query('.kb-thought-space__svg')).not.toBeNull();
    expect(host.queryAll('.kb-thought-space__svg-edge')).toHaveLength(1);
    expect(host.queryAll('.kb-thought-space__svg-node')).toHaveLength(3);

    // Mindmap view (SVG paths + root + branches + leaves)
    controller.update(
      applyThoughtSpacePatches(state, [{ type: 'set_active_view', view: 'mindmap' }])
    );
    expect(host.queryAll('.kb-thought-space__svg-edge')).toHaveLength(5);

    // Outline view
    controller.update(
      applyThoughtSpacePatches(state, [{ type: 'set_active_view', view: 'outline' }])
    );
    expect(host.queryAll('.kb-thought-space__outline-item')).toHaveLength(3);

    // Language switch updates labels via vocabulary bundle
    controller.setBundle(JA, 'ja');
    expect(host.query('.kb-thought-space__shelf-title')?.textContent).toBe('関連資料');

    controller.dispose();
    expect(host.children).toHaveLength(0);
  });

  it('handles 400ms Deixis hover dwell, pin/view/mode/shelf/artifact actions, and in-place highlight', () => {
    const doc = new MiniDocument();
    const host = doc.createElement('div');
    const fakeTime = createFakeTimers();
    const onHoverConfirm = vi.fn();
    const onHoverEnd = vi.fn();
    const onTogglePin = vi.fn();
    const onSwitchView = vi.fn();
    const onSwitchAttentionMode = vi.fn();
    const onOpenShelf = vi.fn();
    const onCloseArtifact = vi.fn();

    const state = sampleState();
    const controller = mountThoughtSpaceCanvas(host as unknown as Element, {
      document: doc as unknown as Document,
      initialState: state,
      bundle: EN,
      locale: 'en',
      now: fakeTime.now,
      timers: fakeTime.timers,
      onHoverConfirm,
      onHoverEnd,
      onTogglePin,
      onSwitchView,
      onSwitchAttentionMode,
      onOpenShelf,
      onCloseArtifact,
    });

    const nodeCard = host.query('.kb-thought-space__card[data-node-id="n2"]')!;
    // Leaving before 400ms cancels hover confirmation.
    nodeCard.dispatch('mouseenter');
    fakeTime.advance(300);
    nodeCard.dispatch('mouseleave');
    fakeTime.advance(200);
    expect(onHoverConfirm).not.toHaveBeenCalled();
    expect(onHoverEnd).toHaveBeenCalledTimes(1);

    // Dwelling >= 400ms confirms Deixis target.
    nodeCard.dispatch('mouseenter');
    fakeTime.advance(400);
    expect(onHoverConfirm).toHaveBeenCalledWith({
      kind: 'node',
      id: 'n2',
      since_ms: 1500,
    });

    // Shelf hover dwell works identically with kind: 'shelf'.
    const shelfItem = host.query('.kb-thought-space__shelf-item[data-shelf-id="s1"]')!;
    shelfItem.dispatch('mouseenter');
    fakeTime.advance(400);
    expect(onHoverConfirm).toHaveBeenLastCalledWith({
      kind: 'shelf',
      id: 's1',
      since_ms: 1900,
    });

    // Toolbar, pin, shelf open, and artifact close actions dispatch properly.
    host.query('.kb-thought-space__tab[data-view="graph"]')?.click();
    expect(onSwitchView).toHaveBeenCalledWith('graph');

    host.query('.kb-thought-space__mode-btn[data-mode="calm"]')?.click();
    expect(onSwitchAttentionMode).toHaveBeenCalledWith('calm');

    nodeCard.query('.kb-thought-space__pin-btn')?.click();
    expect(onTogglePin).toHaveBeenCalledWith('n2');

    shelfItem.query('.kb-thought-space__shelf-btn')?.click();
    expect(onOpenShelf).toHaveBeenCalledWith('s1');

    host.query('.kb-thought-space__close-btn')?.click();
    expect(onCloseArtifact).toHaveBeenCalledWith('art-1');

    // In-place highlight update toggles data-highlighted on the existing node element without re-rendering.
    controller.setHighlight(['n2']);
    expect(nodeCard.getAttribute('data-highlighted')).toBe('true');
    expect(
      host.query('.kb-thought-space__card[data-node-id="n1"]')?.getAttribute('data-highlighted')
    ).toBe('false');

    controller.dispose();
  });

  it('renders media image artifacts safely and drops javascript: URLs', () => {
    const doc = new MiniDocument();
    const host = doc.createElement('div');
    const validPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const state = applyThoughtSpacePatches(
      createThoughtSpaceState({
        session_id: 'ts-media-1',
        scope: { surface: 'presence-studio' },
        now_ms: 1000,
      }),
      [
        {
          type: 'open_artifact',
          artifact: {
            id: 'media-valid',
            kind: 'media',
            title: 'Architecture sketch',
            media_url: validPng,
            caption: 'Whiteboard diagram',
          },
        },
        {
          type: 'open_artifact',
          artifact: {
            id: 'media-bad',
            kind: 'media',
            title: 'Blocked',
            media_url: 'javascript:alert(1)',
          },
        },
      ],
      1100
    );

    const controller = mountThoughtSpaceCanvas(host as unknown as Element, {
      document: doc as unknown as Document,
      initialState: state,
      bundle: EN,
      locale: 'en',
    });

    const imgs = host.queryAll('.kb-thought-space__media-img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('src')).toBe(validPng);
    expect(host.query('.kb-thought-space__media-caption')?.textContent).toBe('Whiteboard diagram');
    controller.dispose();
  });
});
