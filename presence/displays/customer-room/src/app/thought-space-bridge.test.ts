import { describe, expect, it } from 'vitest';
import type { Draft, ViewOpen } from './model.js';
import {
  buildCustomerComparisonArtifact,
  buildCustomerThoughtSpaceState,
} from './thought-space-bridge.js';

function makeView(): ViewOpen {
  return {
    ok: true,
    state: 'open',
    agenda: {
      title: 'Project Kickoff Hearing',
      locale: 'en',
      revision: 1,
      objective: {
        statement: 'Confirm timeline and delivery priorities',
      },
    },
    participant: { name: 'Alex', role: 'decider' },
    content_hash: 'hash-1',
    entries: [
      {
        entry_id: 'e1',
        kind: 'choice',
        question: 'Delivery schedule target',
        options: [
          { label: 'Early Q1', value: 'q1', impact: { schedule: 'fast', cost: 'high' } },
          { label: 'Standard Q2', value: 'q2', impact: { schedule: 'normal', cost: 'base' } },
        ],
        requires_customer: true,
        current: { status: 'open', layer: 'org_default' },
        overridable: true,
        attachments: [{ id: 'att1', name: 'roadmap.png', media_type: 'image/png', bytes: 1024 }],
      },
      {
        entry_id: 'e2',
        kind: 'hearing',
        question: 'Key constraints or compliance notes',
        options: [],
        requires_customer: true,
        current: { status: 'open', layer: 'org_default' },
        overridable: true,
      },
    ],
    receipts: [],
  };
}

describe('Customer-room Shared Thought Space bridge (Phase B-1)', () => {
  it('projects strictly customer-visible agenda items and attachments without leaking internal knowledge', () => {
    const view = makeView();
    const drafts = new Map<string, Draft>([
      ['e1', { choice: 'option', optionIndex: 0, ranking: [], text: '', comment: '' }],
    ]);

    const state = buildCustomerThoughtSpaceState({
      view,
      drafts,
      focusEntryId: 'e1',
      pinnedIds: ['e2'],
      activeView: 'board',
      attentionMode: 'balanced',
      hoverTarget: { kind: 'node', id: 'e1', since_ms: 1000 },
      openedArtifacts: [],
      labels: { answered: 'Answered' },
      nowMs: 5000,
    });

    expect(state.scope.surface).toBe('customer-room');
    expect(state.nodes).toHaveLength(2);
    expect(state.nodes[0]).toMatchObject({
      id: 'e1',
      label: 'Delivery schedule target',
      summary: 'Answered: Early Q1',
      kind: 'agenda_item',
      pinned: false,
    });
    expect(state.nodes[0]?.highlight_until_ms).toBeGreaterThan(5000);
    expect(state.nodes[1]?.pinned).toBe(true);

    // Quiet Shelf contains only agenda attachments, never internal knowledge files.
    expect(state.shelf).toEqual([
      {
        id: 'att-att1',
        title: 'roadmap.png',
        snippet: 'Delivery schedule target',
        kind: 'agenda_attachment',
        source_ref: 'att1',
        provenance_tier: 'confidential',
        opened: false,
      },
    ]);
  });

  it('builds a customer-visible ui:table comparison artifact from agenda options and drafts', () => {
    const view = makeView();
    const drafts = new Map<string, Draft>([
      ['e2', { ranking: [], text: 'ISO 27001 required', comment: '' }],
    ]);

    const artifact = buildCustomerComparisonArtifact(view, drafts, 'Compare options', 7000);
    expect(artifact.kind).toBe('a2ui');
    expect(artifact.title).toBe('Compare options');
    expect(artifact.a2ui_messages?.[0]).toMatchObject({
      type: 'ui:table',
      props: {
        rows: [
          {
            question: 'Delivery schedule target',
            options: 'Early Q1 (fast) / Standard Q2 (normal)',
            draft: '-',
          },
          {
            question: 'Key constraints or compliance notes',
            options: '-',
            draft: 'ISO 27001 required',
          },
        ],
      },
    });
  });
});
