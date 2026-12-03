import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auditChain } from '../governance/audit-chain.js';
import { isPolicyDecisionEnvelope } from '../governance/policy-decision.js';
import {
  DEFAULT_TEAM_ROLE_CAPABILITY_PROFILE,
  RESERVED_GOAL_OP_PREFIX,
  SUBAGENT_CAPABILITY_PROFILES,
  SUBAGENT_PROFILE_CLI_TOOLS,
  TEAM_ROLE_CAPABILITY_PROFILE,
  assertSubagentOpAllowed,
  describeSubagentCapabilityCatalog,
  getSubagentCapabilityProfile,
  isOpAllowedForProfile,
  listSubagentCapabilityProfileNames,
  narrowestCapabilityProfile,
  resolveCapabilityProfileForTeamRole,
  resolveDelegationCapabilityProfile,
} from './subagent-capability-profiles.js';
import {
  getDefaultWorkerEventStream,
  resetDefaultWorkerEventStream,
  type WorkerEventEnvelope,
} from './worker-event-stream.js';
import {
  buildMissionLifecycleService,
  type MissionLifecycleUnderlyingSystem,
} from '../mission/mission-lifecycle-service.js';

vi.mock('../governance/audit-chain.js', () => ({
  auditChain: { record: vi.fn() },
}));

const recordGovernanceAction = vi.fn();
vi.mock('../governance/governance-action-recorder.js', async () => {
  const actual = await vi.importActual<
    typeof import('../governance/governance-action-recorder.js')
  >('../governance/governance-action-recorder.js');
  return {
    ...actual,
    recordGovernanceAction: (...args: unknown[]) => recordGovernanceAction(...args),
  };
});

describe('subagent-capability-profiles (KD-05)', () => {
  beforeEach(() => {
    vi.mocked(auditChain.record).mockClear();
    recordGovernanceAction.mockClear();
    resetDefaultWorkerEventStream();
  });

  afterEach(() => {
    resetDefaultWorkerEventStream();
  });

  it('registers at least the three required tiers: implementer, explorer, planner', () => {
    const names = listSubagentCapabilityProfileNames();
    expect(names).toContain('implementer');
    expect(names).toContain('explorer');
    expect(names).toContain('planner');
    expect(names.length).toBeGreaterThanOrEqual(3);
  });

  it('every registered profile is a well-formed typed capability record', () => {
    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      expect(typeof profile.name).toBe('string');
      expect(profile.name.length).toBeGreaterThan(0);
      expect(typeof profile.description).toBe('string');
      expect(typeof profile.whenToUse).toBe('string');
      expect(typeof profile.systemPromptPrefix).toBe('string');
      expect(profile.allowedOps === '*' || Array.isArray(profile.allowedOps)).toBe(true);
    }
  });

  it('throws a descriptive error for an unregistered tier name', () => {
    expect(() => getSubagentCapabilityProfile('nonexistent-tier')).toThrow(
      /SUBAGENT_PROFILE_UNKNOWN/
    );
  });

  it('reflects the live registry into the catalog description (boundary follows registration)', () => {
    const catalog = describeSubagentCapabilityCatalog();
    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      expect(catalog).toContain(profile.name);
      expect(catalog).toContain(profile.whenToUse);
    }
  });

  it('implementer tier (full write) allows an arbitrary write-type op', () => {
    const decision = assertSubagentOpAllowed({ profileName: 'implementer', opId: 'file:write' });
    expect(decision.allowed).toBe(true);
  });

  it('explorer tier (read-only) allows its declared read ops', () => {
    const decision = assertSubagentOpAllowed({ profileName: 'explorer', opId: 'file:read' });
    expect(decision.allowed).toBe(true);
  });

  it('acceptance criterion 1: explorer tier rejects a write-type op via policy and records it to the worker event stream envelope', () => {
    const events: WorkerEventEnvelope[] = [];
    getDefaultWorkerEventStream().subscribe((event) => events.push(event));

    expect(() =>
      assertSubagentOpAllowed({
        profileName: 'explorer',
        opId: 'file:write',
        delegationId: 'deleg-1',
      })
    ).toThrow(/SUBAGENT_POLICY_BLOCKED/);

    // Recorded to the kill-switch audit trail and the audit chain (existing
    // governance mechanisms), and reflected as a governance_action envelope
    // on the worker event stream.
    expect(recordGovernanceAction).toHaveBeenCalledWith(
      'subagent',
      'file:write',
      expect.stringContaining('subagent_tier_denied:explorer'),
      true
    );
    expect(auditChain.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'policy_violation',
        operation: 'file:write',
        result: 'failed',
        metadata: expect.objectContaining({
          subagent_profile: 'explorer',
          delegation_id: 'deleg-1',
        }),
      })
    );

    // The shared policy-decision envelope rides the same record: validated
    // shape, engine verdict normalized, legacy metadata preserved alongside.
    const auditCall = vi.mocked(auditChain.record).mock.calls.at(-1)?.[0] as {
      reason?: string;
      metadata?: Record<string, unknown>;
    };
    expect(isPolicyDecisionEnvelope(auditCall.metadata?.policy_decision)).toBe(true);
    const envelope = auditCall.metadata?.policy_decision as {
      policy_id: string;
      raw_verdict: string;
      verdict: string;
    };
    expect(envelope.policy_id).toBeTruthy();
    expect(envelope.raw_verdict).toBe('deny');
    expect(envelope.verdict).toBe('deny');
    expect(auditCall.metadata?.subagent_profile).toBe('explorer');
    expect(auditCall.metadata?.delegation_id).toBe('deleg-1');

    const governanceEvents = events.filter((event) => event.type === 'governance_action');
    expect(governanceEvents).toHaveLength(1);
    expect(governanceEvents[0]?.payload).toMatchObject({
      kind: 'subagent_op_denied',
      profile: 'explorer',
      op: 'file:write',
      delegation_id: 'deleg-1',
    });
  });

  it('planner tier (no exec, no writes) rejects any op, including reads', () => {
    expect(() => assertSubagentOpAllowed({ profileName: 'planner', opId: 'file:read' })).toThrow(
      /SUBAGENT_POLICY_BLOCKED/
    );
    expect(() => assertSubagentOpAllowed({ profileName: 'planner', opId: 'exec:run' })).toThrow(
      /SUBAGENT_POLICY_BLOCKED/
    );
  });

  it('reserved goal:* ops are denied for every tier, including implementer (KD-01 reservation)', () => {
    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      expect(isOpAllowedForProfile(profile, `${RESERVED_GOAL_OP_PREFIX}update`)).toBe(false);
      expect(() =>
        assertSubagentOpAllowed({
          profileName: profile.name,
          opId: `${RESERVED_GOAL_OP_PREFIX}update`,
        })
      ).toThrow(/KD-01/);
    }
  });

  it('reserved-goal denial audit carries the reservation rationale at top level and the engine message inside the envelope', () => {
    vi.mocked(auditChain.record).mockClear();
    expect(() =>
      assertSubagentOpAllowed({
        profileName: 'implementer',
        opId: `${RESERVED_GOAL_OP_PREFIX}update`,
      })
    ).toThrow(/KD-01/);
    const auditCall = vi.mocked(auditChain.record).mock.calls.at(-1)?.[0] as {
      reason?: string;
      metadata?: Record<string, unknown>;
    };
    expect(auditCall.reason).toContain('reserved for the main worker');
    const envelope = auditCall.metadata?.policy_decision as {
      reason?: string;
      raw_verdict: string;
      verdict: string;
    };
    expect(isPolicyDecisionEnvelope(auditCall.metadata?.policy_decision)).toBe(true);
    expect(envelope.verdict).toBe('deny');
    expect(envelope.raw_verdict).toBe('deny');
    // The envelope keeps the evaluator's own rationale, distinct from the
    // audit-level reservation override — present, not vacuously absent.
    expect(typeof envelope.reason).toBe('string');
    expect(envelope.reason).not.toContain('reserved for the main worker');
  });

  it('throws for an unknown profile name passed to assertSubagentOpAllowed', () => {
    expect(() =>
      assertSubagentOpAllowed({ profileName: 'nonexistent-tier', opId: 'file:read' })
    ).toThrow(/SUBAGENT_PROFILE_UNKNOWN/);
  });

  it('every registered profile declares a non-null cliTools array (Wave-3: single SSoT for the CLI tool surface)', () => {
    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      expect(Array.isArray(profile.cliTools)).toBe(true);
    }
  });

  it('SUBAGENT_PROFILE_CLI_TOOLS is derived from (not a hand-typed copy of) the registry: same array reference per profile', () => {
    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      expect(SUBAGENT_PROFILE_CLI_TOOLS[profile.name]).toBe(profile.cliTools);
    }
  });

  it('resolveCapabilityProfileForTeamRole resolves known roles and falls back to the default for unknown ones', () => {
    expect(resolveCapabilityProfileForTeamRole('implementer')).toBe('implementer');
    expect(resolveCapabilityProfileForTeamRole('reviewer')).toBe('explorer');
    expect(resolveCapabilityProfileForTeamRole('devils_advocate')).toBe('explorer');
    expect(resolveCapabilityProfileForTeamRole('facilitator')).toBe('planner');
    expect(resolveCapabilityProfileForTeamRole('some_future_role')).toBe(
      DEFAULT_TEAM_ROLE_CAPABILITY_PROFILE
    );
  });

  it('every TEAM_ROLE_CAPABILITY_PROFILE target names a registered capability tier', () => {
    const known = new Set(listSubagentCapabilityProfileNames());
    for (const [role, profileName] of Object.entries(TEAM_ROLE_CAPABILITY_PROFILE)) {
      expect(
        known.has(profileName),
        `role "${role}" maps to unregistered tier "${profileName}"`
      ).toBe(true);
    }
    expect(known.has(DEFAULT_TEAM_ROLE_CAPABILITY_PROFILE)).toBe(true);
  });

  // SO-03 boundary test: mission-owner authority (SO-01's lifecycle verbs —
  // start/checkpoint/gate approval/finish/etc.) must never be reachable
  // through a KD-05 worker-delegation tier. Derives the verb list from the
  // real SO-01 facade (buildMissionLifecycleService) instead of a hand-typed
  // copy, so a future lifecycle verb added there is automatically checked
  // here too.
  it('SO-03: no KD-05 tier exposes an SO-01 mission-lifecycle verb as an op or CLI tool', () => {
    const stubSystem: MissionLifecycleUnderlyingSystem = {
      create: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
      createCheckpoint: vi.fn(async () => ({}) as any),
      verifyMission: vi.fn(async () => undefined),
      finishMission: vi.fn(async () => undefined),
      staffMissionTeam: vi.fn(async () => ({}) as any),
      prewarmMissionTeam: vi.fn(async () => ({}) as any),
      dispatchMissionWorkItems: vi.fn(async () => ({}) as any),
      pauseMission: vi.fn(async () => undefined),
      resumeMission: vi.fn(async () => undefined),
    };
    const facade = buildMissionLifecycleService(stubSystem);
    const lifecycleVerbs = Object.keys(facade).filter((key) => key !== 'status');
    expect(lifecycleVerbs.length).toBeGreaterThan(0);

    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      const ops = profile.allowedOps === '*' ? [] : profile.allowedOps;
      for (const verb of lifecycleVerbs) {
        expect(
          ops.some((op) => op.toLowerCase().includes(verb.toLowerCase())),
          `tier "${profile.name}" allowedOps must not expose lifecycle verb "${verb}"`
        ).toBe(false);
        expect(
          profile.cliTools.some((tool) => tool.toLowerCase() === verb.toLowerCase()),
          `tier "${profile.name}" cliTools must not expose lifecycle verb "${verb}"`
        ).toBe(false);
      }
    }
  });

  it('every explicit allowlist entry resolves against the real actuator op registry', async () => {
    const { listKnownActuatorOps } = await import('../actuator/actuator-op-registry.js');
    for (const profile of SUBAGENT_CAPABILITY_PROFILES) {
      if (profile.allowedOps === '*') continue;
      for (const entry of profile.allowedOps) {
        const [domain, op] = entry.split(':');
        expect(domain, `allowlist entry "${entry}" must be domain-qualified`).toBeTruthy();
        expect(op, `allowlist entry "${entry}" must be domain-qualified`).toBeTruthy();
        expect(
          listKnownActuatorOps(domain).includes(op),
          `allowlist entry "${entry}" (tier "${profile.name}") does not exist in the actuator op registry — fictional op vocabulary defeats the tier`
        ).toBe(true);
      }
    }
  });
});

describe('resolveDelegationCapabilityProfile', () => {
  it('keeps a reviewer role read-only even for implementation purpose', () => {
    expect(
      resolveDelegationCapabilityProfile({ teamRole: 'reviewer', purpose: 'implementation' })
    ).toBe('explorer');
  });

  it('caps an implementer role at read-only when the purpose is review', () => {
    expect(resolveDelegationCapabilityProfile({ teamRole: 'implementer', purpose: 'review' })).toBe(
      'explorer'
    );
  });

  it('lets an implementer role keep write access for implementation purpose', () => {
    expect(
      resolveDelegationCapabilityProfile({ teamRole: 'implementer', purpose: 'implementation' })
    ).toBe('implementer');
  });

  it('projects coordination roles to the no-exec tier', () => {
    expect(
      resolveDelegationCapabilityProfile({ teamRole: 'orchestrator', purpose: 'implementation' })
    ).toBe('planner');
  });

  it('falls back to the purpose ceiling when no team role is given', () => {
    expect(resolveDelegationCapabilityProfile({ purpose: 'review' })).toBe('explorer');
    expect(resolveDelegationCapabilityProfile({ purpose: 'implementation' })).toBe('implementer');
    expect(resolveDelegationCapabilityProfile({})).toBe('implementer');
  });

  it('fails closed on an unknown tier name passed to narrowestCapabilityProfile', () => {
    expect(narrowestCapabilityProfile('nonexistent-tier', 'implementer')).toBe('planner');
    expect(narrowestCapabilityProfile()).toBe('planner');
  });
});
