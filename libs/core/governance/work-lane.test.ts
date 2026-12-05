import { describe, expect, it } from 'vitest';
import type { Charter } from './accountability-charter.js';
import {
  classifyLaneEscalation,
  collectLaneMissions,
  missionDirectoryTier,
  collectLaneEscalations,
  evaluateWorkLane,
  workLaneWindowStart,
  WORK_LANE_ESCALATION_LOOKBACK_MS,
  type WorkLaneAuditEntry,
  type WorkLaneFacts,
} from './work-lane.js';

const NOW = new Date('2026-12-05T12:00:00.000Z');

function narrowCharter(
  envelope: Partial<Charter['envelope']> = {},
  accountable: Partial<Charter['accountable']> = {}
): Charter {
  return {
    charter_id: 'ch-person',
    scope: { kind: 'person' },
    accountable: {
      actor: 'user:owner',
      authority_basis: { kind: 'self' },
      accepted_at: '2026-12-05T06:00:00.000Z',
      ...accountable,
      expires_at: '2026-12-31T00:00:00.000Z',
      statement_sha256: 'x'.repeat(64),
      deputies: [],
      ...accountable,
    },
    envelope: {
      money: { currency: 'JPY', per_action: 0, per_day: 0, per_month: 0 },
      data_tier: { read: ['public'], write: ['public'] },
      external_effects: { payment: 'forbid' },
      irreversible: 'named_actions_only',
      ...envelope,
    },
    appetite: {
      max_loss_per_incident: 0,
      reputational_class_max: 'A',
      blast_radius_max: { recipients: 0, systems: 1 },
      tripwires: [],
    },
  } as Charter;
}

function facts(overrides: Partial<WorkLaneFacts> = {}): WorkLaneFacts {
  return {
    operations_halted: false,
    tenant_selected: false,
    active_missions: [],
    person_charters: [{ charter: narrowCharter(), tripwires_hit: [] }],
    escalations: [],
    ...overrides,
  };
}

function audit(overrides: Partial<WorkLaneAuditEntry>): WorkLaneAuditEntry {
  return {
    timestamp: '2026-12-05T10:00:00.000Z',
    agentId: 'agent',
    action: 'claude_code_tool',
    operation: 'Edit',
    result: 'completed',
    ...overrides,
  };
}

describe('evaluateWorkLane', () => {
  it('is light for public work under a narrow person charter with nothing escalated', () => {
    expect(
      evaluateWorkLane(facts({ active_missions: [{ mission_id: 'MSN-A', tier: 'public' }] }))
    ).toEqual({ lane: 'light', reasons: [] });
  });

  it('is full without facts (fail closed)', () => {
    expect(evaluateWorkLane(null)).toEqual({ lane: 'full', reasons: ['lane_facts_unavailable'] });
    expect(evaluateWorkLane(undefined).lane).toBe('full');
  });

  it('never infers responsibility: no person charter means full, whatever else holds', () => {
    expect(evaluateWorkLane(facts({ person_charters: [] }))).toEqual({
      lane: 'full',
      reasons: ['no_person_charter'],
    });
  });

  it('is full when the charter allows an external effect, an operation or spending', () => {
    const wide = (envelope: Partial<Charter['envelope']>) =>
      evaluateWorkLane(
        facts({ person_charters: [{ charter: narrowCharter(envelope), tripwires_hit: [] }] })
      ).reasons;
    expect(wide({ external_effects: { publish_public: 'allow_with_review' } })).toEqual([
      'charter_allows_external_effects',
    ]);
    expect(
      wide({
        external_operations: [
          { operation_id: 'x' },
        ] as never as Charter['envelope']['external_operations'],
      })
    ).toEqual(['charter_allows_external_effects']);
    expect(wide({ money: { currency: 'JPY', per_action: 0, per_day: 100, per_month: 0 } })).toEqual(
      ['charter_allows_spend']
    );
    expect(wide({ money: { currency: 'JPY', per_action: 10, per_day: 0, per_month: 0 } })).toEqual([
      'charter_allows_spend',
    ]);
  });

  it('never qualifies an agent-relayed charter', () => {
    const relayed = narrowCharter(
      {},
      { authority_basis: { kind: 'self', evidence_ref: 'agent-relayed:chat-1' } }
    );
    expect(
      evaluateWorkLane(facts({ person_charters: [{ charter: relayed, tripwires_hit: [] }] }))
    ).toEqual({ lane: 'full', reasons: ['charter_agent_relayed'] });
  });

  it('requires the narrow envelope: no irreversible action, public data, no overrides', () => {
    const vocabulary = [
      {
        decision_type: 'internal_task_assignment',
        action_class: 'internal_decision',
        reversible: true,
      },
      { decision_type: 'external_reply', action_class: 'send_message_external', reversible: false },
    ];
    const reasons = (envelope: Partial<Charter['envelope']>) =>
      evaluateWorkLane(
        facts({
          person_charters: [{ charter: narrowCharter(envelope), tripwires_hit: [] }],
          decision_vocabulary: vocabulary,
        })
      ).reasons;
    expect(reasons({ irreversible: 'named_actions_only', irreversible_named_actions: [] })).toEqual(
      []
    );
    expect(reasons({ irreversible: 'forbid' })).toEqual([]);
    expect(reasons({ irreversible: 'allow' })).toEqual(['charter_allows_irreversible']);
    expect(
      reasons({ irreversible: 'named_actions_only', irreversible_named_actions: ['vcs:pr_merge'] })
    ).toEqual(['charter_allows_irreversible']);
    expect(reasons({ data_tier: { read: ['public'], write: ['confidential:acme'] } })).toEqual([
      'charter_non_public_data',
    ]);
    expect(reasons({ data_tier: { read: ['personal'], write: [] } })).toEqual([
      'charter_non_public_data',
    ]);
    expect(reasons({ supersedes_decision_rights: true })).toEqual([
      'charter_supersedes_decision_rights',
    ]);
    expect(reasons({ delegated_decisions: { internal_task_assignment: 'allow' } })).toEqual([]);
    expect(reasons({ delegated_decisions: { external_reply: 'allow' } })).toEqual([
      'charter_delegates_decisions',
    ]);
    expect(reasons({ delegated_decisions: { unknown_type: 'allow_with_review' } })).toEqual([
      'charter_delegates_decisions',
    ]);
    expect(reasons({ delegated_decisions: { external_reply: 'forbid' } })).toEqual([]);
    expect(
      reasons({
        information_flow: {
          purposes: ['x'],
          recipient_classes: ['known_counterparty'],
          categories: ['routine_business'],
          max_attachments: 0,
        },
      })
    ).toEqual(['charter_allows_external_effects']);
    // Without the vocabulary, any delegated decision is wide (fail closed).
    expect(
      evaluateWorkLane(
        facts({
          person_charters: [
            {
              charter: narrowCharter({
                delegated_decisions: { internal_task_assignment: 'allow' },
              }),
              tripwires_hit: [],
            },
          ],
        })
      ).reasons
    ).toEqual(['charter_delegates_decisions']);
  });

  it('treats a non-public process tier and unknown mission tiers as not public', () => {
    expect(evaluateWorkLane(facts({ non_public_tier: true })).reasons).toEqual(['non_public_tier']);
    expect(
      evaluateWorkLane(facts({ active_missions: [{ mission_id: 'MSN-X', tier: 'unknown' }] }))
        .reasons
    ).toEqual(['active_non_public_mission']);
    expect(evaluateWorkLane(facts({ active_missions: [{ mission_id: 'MSN-X' }] })).reasons).toEqual(
      ['active_non_public_mission']
    );
  });

  it('reports every reason in a fixed order', () => {
    const result = evaluateWorkLane(
      facts({
        operations_halted: true,
        tenant_selected: true,
        active_missions: [
          { mission_id: 'MSN-C', tier: 'confidential' },
          { mission_id: 'MSN-T', tier: 'public', tenant_slug: 'acme' },
        ],
        person_charters: [{ charter: narrowCharter(), tripwires_hit: ['manual-stop'] }],
        mandatory_triggers: ['customer_signoff'],
        escalations: [
          { kind: 'approval_request', at: NOW.toISOString(), action: 'approval_gate' },
          { kind: 'tier_write', at: NOW.toISOString(), action: 'tenant.scope_violation' },
          { kind: 'egress_request', at: NOW.toISOString(), action: 'egress_request' },
        ],
      })
    );
    expect(result).toEqual({
      lane: 'full',
      reasons: [
        'operations_halted',
        'tenant_selected',
        'active_non_public_mission',
        'charter_tripwire_hit',
        'mandatory_trigger',
        'escalated_tier_write',
        'escalated_egress_request',
        'escalated_approval_request',
      ],
    });
  });
});

describe('classifyLaneEscalation', () => {
  it('names tier, egress and approval escalations and ignores ordinary work', () => {
    expect(classifyLaneEscalation(audit({}))).toBeNull();
    expect(classifyLaneEscalation(audit({ tenantSlug: 'acme' }))).toBe('tier_write');
    expect(
      classifyLaneEscalation(
        audit({ agentId: 'tier-guard', action: 'tenant.scope_violation', result: 'denied' })
      )
    ).toBe('tier_write');
    expect(
      classifyLaneEscalation(
        audit({ action: 'policy_violation', operation: 'file_write', result: 'failed' })
      )
    ).toBe('tier_write');
    expect(classifyLaneEscalation(audit({ action: 'egress_request', result: 'failed' }))).toBe(
      'egress_request'
    );
    expect(
      classifyLaneEscalation(
        audit({
          action: 'egress_request',
          result: 'completed',
          metadata: { hostname: 'api.example.com' },
        })
      )
    ).toBe('egress_request');
    expect(
      classifyLaneEscalation(
        audit({
          action: 'egress_request',
          result: 'completed',
          metadata: { hostname: '127.0.0.1' },
        })
      )
    ).toBeNull();
    expect(
      classifyLaneEscalation(
        audit({
          action: 'egress_request',
          result: 'completed',
          metadata: { hostname: 'localhost' },
        })
      )
    ).toBeNull();
    expect(classifyLaneEscalation(audit({ action: 'approval_gate', result: 'denied' }))).toBe(
      'approval_request'
    );
    for (const reason of [
      'Existing approval found',
      'Veto window elapsed without objection',
      'auto_approved_via_session_cache',
      'Decision rights allow internal_task_assignment',
      'charter',
    ])
      expect(
        classifyLaneEscalation(audit({ action: 'approval_gate', result: 'allowed', reason }))
      ).toBe('approval_request');
    expect(
      classifyLaneEscalation(
        audit({
          action: 'approval_gate',
          result: 'allowed',
          reason: 'No approval required by policy',
        })
      )
    ).toBeNull();
    // A HOTL profile demotion records the same reason with a profile tier: it escalates.
    expect(
      classifyLaneEscalation(
        audit({
          action: 'approval_gate',
          result: 'allowed',
          reason: 'No approval required by policy',
          metadata: { profileTier: 'auto' },
        })
      )
    ).toBe('approval_request');
    // Only IPv4 literals in 127/8 are loopback, not names that start with 127.
    expect(
      classifyLaneEscalation(
        audit({ action: 'egress_request', metadata: { hostname: '127.example.com' } })
      )
    ).toBe('egress_request');
    expect(
      classifyLaneEscalation(
        audit({ action: 'egress_request', metadata: { hostname: '127.0.0.53' } })
      )
    ).toBeNull();
    expect(
      classifyLaneEscalation(audit({ action: 'egress_request', metadata: { hostname: '::1' } }))
    ).toBeNull();
    expect(
      classifyLaneEscalation(audit({ agentId: 'tier-guard', action: 'tenant.registry_read' }))
    ).toBeNull();
  });
});

describe('lane window', () => {
  it('starts at the latest surface-signed charter signature, at most one day back', () => {
    const signedAt = (accepted_at: string, evidence_ref?: string) =>
      narrowCharter(
        {},
        {
          accepted_at,
          authority_basis: { kind: 'self', ...(evidence_ref ? { evidence_ref } : {}) },
        }
      );
    expect(workLaneWindowStart([signedAt('2026-12-05T06:00:00.000Z')], NOW).toISOString()).toBe(
      '2026-12-05T06:00:00.000Z'
    );
    expect(
      workLaneWindowStart([signedAt('2026-11-01T00:00:00.000Z'), signedAt('bogus')], NOW).getTime()
    ).toBe(NOW.getTime() - WORK_LANE_ESCALATION_LOOKBACK_MS);
    // An agent-relayed charter never opens or resets the window.
    expect(
      workLaneWindowStart(
        [signedAt('2026-12-05T11:00:00.000Z', 'agent-relayed:chat')],
        NOW
      ).getTime()
    ).toBe(NOW.getTime() - WORK_LANE_ESCALATION_LOOKBACK_MS);
    expect(workLaneWindowStart([], NOW).getTime()).toBe(
      NOW.getTime() - WORK_LANE_ESCALATION_LOOKBACK_MS
    );
  });

  it('collects escalations at or after the window start only', () => {
    const since = new Date('2026-12-05T06:00:00.000Z');
    const entries = [
      audit({ timestamp: '2026-12-05T05:59:59.000Z', action: 'approval_gate', result: 'denied' }),
      audit({
        timestamp: '2026-12-05T06:00:00.000Z',
        action: 'egress_request',
        result: 'failed',
        metadata: { hostname: 'api.example.com' },
      }),
      audit({ timestamp: 'not-a-time', action: 'approval_gate', result: 'denied' }),
    ];
    expect(collectLaneEscalations(entries, since)).toEqual([
      { kind: 'egress_request', at: '2026-12-05T06:00:00.000Z', action: 'egress_request' },
    ]);
  });
});

describe('lane missions by configured root', () => {
  const DIRS = {
    personal: 'knowledge/personal/missions',
    confidential: 'active/missions/confidential',
    public: 'active/missions/public',
    archive: 'active/archive/missions',
  };

  it('maps paths to the configured roots, archive, or unknown', () => {
    expect(missionDirectoryTier('knowledge/personal/missions/MSN-P', DIRS)).toBe('personal');
    expect(missionDirectoryTier('active/missions/confidential/acme/MSN-C', DIRS)).toBe(
      'confidential'
    );
    expect(missionDirectoryTier('active/missions/public/MSN-A', DIRS)).toBe('public');
    expect(missionDirectoryTier('active/archive/missions/public/MSN-OLD', DIRS)).toBe('archive');
    expect(missionDirectoryTier('active/missions/publicity/MSN-X', DIRS)).toBe('unknown');
    expect(missionDirectoryTier('elsewhere/MSN-X', DIRS)).toBe('unknown');
  });

  it('an active mission under knowledge/personal/missions makes the lane full', () => {
    const missions = collectLaneMissions(
      [
        { missionId: 'MSN-P', relativePath: 'knowledge/personal/missions/MSN-P' },
        { missionId: 'MSN-A', relativePath: 'active/missions/public/MSN-A' },
        { missionId: 'MSN-OLD', relativePath: 'active/archive/missions/public/MSN-OLD' },
      ],
      DIRS,
      (id) => ({ status: 'active', tier: id === 'MSN-P' ? 'personal' : 'public' })
    );
    expect(missions.map((m) => [m.mission_id, m.tier])).toEqual([
      ['MSN-P', 'personal'],
      ['MSN-A', 'public'],
    ]);
    expect(evaluateWorkLane(facts({ active_missions: missions }))).toEqual({
      lane: 'full',
      reasons: ['active_non_public_mission'],
    });
  });

  it('fails closed on unreadable, unrooted and unresolved bound missions', () => {
    const missions = collectLaneMissions(
      [
        { missionId: 'MSN-C', relativePath: 'active/missions/confidential/MSN-C' },
        { missionId: 'MSN-X', relativePath: 'somewhere/else/MSN-X' },
        { missionId: 'MSN-DONE', relativePath: 'active/missions/public/MSN-DONE' },
      ],
      DIRS,
      (id) => {
        if (id === 'MSN-C') throw new Error('refused');
        return { status: id === 'MSN-DONE' ? 'completed' : 'active', tier: 'public' };
      },
      'MSN-GONE'
    );
    expect(missions.map((m) => [m.mission_id, m.tier])).toEqual([
      ['MSN-C', 'confidential'],
      ['MSN-X', 'unknown'],
      ['MSN-GONE', 'unknown'],
    ]);
  });
});
