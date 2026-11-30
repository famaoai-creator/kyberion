import {
  appendActionRecord,
  readDotActionLedger,
  readDotActionLedgerStrict,
} from './dot-action-ledger.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../authn/stance-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../authn/stance-resolver.js')>();
  const { customerRootWithSodOverlay } =
    await import('../governance/__tests__/sod-overlay-state.js');
  return { ...actual, stanceRoot: customerRootWithSodOverlay(actual.stanceRoot) };
});
import {
  clearSeparationOfDuties,
  setSeparationOfDuties,
  useSeparationOfDutiesOverlay,
} from '../governance/__tests__/sod-overlay.js';
import { pathResolver } from '../path-resolver.js';

import { randomUUID } from 'node:crypto';

import { safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import type {
  AutonomousOpsGateInput,
  AutonomousOpsGateResult,
} from '../governance/autonomous-ops-gate.js';
import { resolveInterventionLevel } from '../governance/approval-decision-card.js';
import type {
  RouteAutonomousDecisionInput,
  RoutedDecision,
} from '../governance/approval-decision-routing.js';
import type { ApprovalRequestRecord } from '../governance/approval-store.js';
import { VETO_WINDOW_DECIDER } from '../governance/approval-veto-window.js';
import type { CreateWorkItemInput, WorkItem } from '../workforce/work-coordination-types.js';
import { createWorkItem } from '../workforce/work-coordination.js';
import type { DotCharter } from './dot-charter.js';
import {
  composeDotDigest,
  currentDotActions,
  dispatchDotProposals,
  dotBoundsPromptLines,
  effectiveDotExecutionShapes,
  dotNotificationRoute,
  dotDelegationCapacity,
  settleDotCapacityActions,
  maybeSendDotDigest,
  runDotHousekeeping,
  settleDotParkedActions,
  reconcileDotAdmissions,
  supersedeDotParkedAction,
  type DotDispatchDeps,
} from './dot-dispatch.js';
import {
  learnedDotDecisionFloor,
  measureDotSuccessSignals,
  readDotFeedback,
  recordDotFeedback,
} from './dot-feedback.js';
import { appendDotInboxEntry } from './dot-inbox.js';
import { setDotBudgetThrottleForTests } from './dot-budget.js';
import { evaluateDotTriggersDue } from './dot-runtime.js';
import { DOT_TASK_SESSION_UNAVAILABLE_GUIDANCE } from './dot-proposals.js';
import { dotStatePath } from './dot-state-paths.js';
import type { DotProposal } from './dot-proposals.js';
import { dotAutonomyDispositionOverride } from './dot-autonomy.js';
import { DOT_DISPOSITION_OVERRIDES } from './dot-extension-registry.js';

const TEST_ROOT = `active/shared/tmp/dot-dispatch-tests-${randomUUID()}`;
const RANK = { auto: 0, notify: 1, approve: 2 } as const;

const CHARTER: DotCharter = {
  kind: 'dot-charter',
  dot_id: 'org-ops',
  version: '1.0.0',
  title: 'Org ops',
  purpose: 'Keep the organization loop moving.',
  status: 'active',
  scope: { tier: 'confidential', tenant_slug: 'acme', organization_id: 'acme-team' },
  goal: { statement: 'No overdue operations.' },
  attention: { triggers: [{ kind: 'cron', cron: '0 9 * * *', timezone: 'UTC' }] },
  authority: {
    authority_role: 'organization_operator',
    allowed_execution_shapes: ['direct_reply', 'pipeline'],
    max_concurrent_delegations: 2,
  },
  notification: { deliver_to: { surface: 'slack', channel: 'C-EXEC' } },
  runtime: { heartbeat_id: 'dot-org-ops' },
};

const PROPOSAL: DotProposal = {
  action_id: 'dot_delegate_work',
  title: 'Tick overdue operations',
  objective: 'Run the overdue operation tick.',
  execution_shape: 'direct_reply',
};

function gateResult(
  input: AutonomousOpsGateInput,
  base: AutonomousOpsGateResult['decision'],
  extra: Partial<AutonomousOpsGateResult> = {}
): AutonomousOpsGateResult {
  const requested = input.requestedDecision;
  const decision = requested && RANK[requested] > RANK[base] ? requested : base;
  return {
    actionId: input.actionId,
    decision,
    allowed: true,
    score: 0,
    maxScore: 6,
    policyVersion: 'test',
    executionMode: 'apply',
    reason: 'test gate',
    axes: { scope: 0, reversibility: 0, sensitivity: 0, confidence: 0 },
    shadow: false,
    escalations: [],
    highRiskPathMatches: [],
    ...extra,
  };
}

interface Harness {
  deps: DotDispatchDeps;
  gateInputs: AutonomousOpsGateInput[];
  routed: RouteAutonomousDecisionInput[];
  items: CreateWorkItemInput[];
  notes: Array<{ event: string; title: string; route?: unknown }>;
  audits: Array<{ agentId: string; operation: string; result: string }>;
  inbox: unknown[];
  approvals: Map<string, ApprovalRequestRecord>;
}

function harness(
  base: AutonomousOpsGateResult['decision'] = 'auto',
  overrides: Partial<DotDispatchDeps> = {},
  gateExtra: Partial<AutonomousOpsGateResult> = {}
): Harness {
  const h: Harness = {
    gateInputs: [],
    routed: [],
    items: [],
    notes: [],
    audits: [],
    inbox: [],
    approvals: new Map(),
    deps: {},
  };
  let requestSeq = 0;
  h.deps = {
    rootDir: TEST_ROOT,
    now: () => new Date('2026-10-04T09:00:10Z'),
    gate: (input) => {
      h.gateInputs.push(input);
      return gateResult(input, base, gateExtra);
    },
    route: (input): RoutedDecision => {
      h.routed.push(input);
      const level = resolveInterventionLevel(input.gate);
      if (level === 'none' || level === 'fyi') {
        return {
          level,
          timing: 'digest',
          proceed: true,
          parked: false,
          shadow: false,
          notified: false,
        };
      }
      requestSeq += 1;
      return {
        level,
        timing: 'immediate',
        proceed: false,
        parked: true,
        shadow: false,
        requestId: `req-${requestSeq}`,
        notified: true,
      };
    },
    createWorkItem: (input) => {
      h.items.push(input);
      return { item_id: `witem-${h.items.length}` } as WorkItem;
    },
    countOpenWorkItems: () => 0,
    listCharters: () => [CHARTER],
    assertTenant: () => {},
    appendInbox: (input) => void h.inbox.push(input),
    notify: (event, payload, options) => {
      h.notes.push({ event, title: payload.title, route: options.route });
      return true;
    },
    audit: (entry) => void h.audits.push(entry),
    loadApproval: (id) => h.approvals.get(id) ?? null,
    feedback: { onRejection: () => {} },
    ...overrides,
  };
  return h;
}

function approval(
  status: ApprovalRequestRecord['status'],
  decidedBy = 'user:owner',
  decidedByType: ApprovalRequestRecord['decidedByType'] = 'human'
): ApprovalRequestRecord {
  return { status, decidedBy, decidedByType } as ApprovalRequestRecord;
}

// Hermetic: the budget floor contributor must never read real usage metrics.
beforeEach(() => {
  setDotBudgetThrottleForTests(() => 'normal');
});

afterEach(() => {
  setDotBudgetThrottleForTests(undefined);
  safeRmSync(TEST_ROOT, { recursive: true, force: true });
});

// Per-test overlay file for switching separation of duties on/off.
useSeparationOfDutiesOverlay(
  pathResolver.sharedTmp(`sod-overlay-dot-dispatch-${process.pid}.json`)
);

describe('dispatchDotProposals — decision and delegation', () => {
  it('refuses a subgraph proposal without a Project before requesting approval', () => {
    const pipeline = 'pipelines/continuous-managed-work.json';
    const charter = {
      ...CHARTER,
      authority: { ...CHARTER.authority, allowed_pipelines: [pipeline] },
    };
    const h = harness();
    const { records } = dispatchDotProposals(charter, [{
      ...PROPOSAL, execution_shape: 'pipeline', pipeline_ref: pipeline,
      continuous_work: {
        kind: 'project_subgraph',
        missions: [{ key: 'inspect', title: 'Inspect', goal: 'Find cause', success_condition: 'Verified' }],
      },
    }], h.deps);
    expect(records[0]).toMatchObject({
      status: 'refused',
      reason: expect.stringContaining('existing Project'),
    });
    expect(h.routed).toHaveLength(0);
  });

  it('shows development autoeffects and links all64 exact files to the same scoped admission hash', () => {
    const pipeline = 'pipelines/continuous-managed-work.json';
    const charter = {
      ...CHARTER,
      scope: { ...CHARTER.scope, project_id: 'PRJ-ACME' },
      authority: { ...CHARTER.authority, allowed_pipelines: [pipeline] },
    };
    const paths = Array.from({ length: 64 }, (_, index) => `libs/core/approved-file-${index}.ts`);
    const development = {
      cwd: '.',
      repository_url: 'https://github.com/owner/repository',
      source_edit_paths: paths,
      implementation_task_id: 'execution-implement',
      review_task_id: 'self_review-code-review',
      title: 'fix: improve',
      body_file: 'evidence/pr-body.md',
      max_repairs: 2,
    };
    const proposal: DotProposal = {
      ...PROPOSAL,
      execution_shape: 'pipeline',
      pipeline_ref: pipeline,
      objective: 'Noncritical objective '.repeat(80),
      continuous_work: {
        kind: 'mission',
        missions: [
          {
            key: 'improve',
            title: 'Improve',
            goal: 'Implement approved change',
            success_condition: 'Verified merge',
            development,
          },
        ],
      },
    };
    const h = harness();
    const first = dispatchDotProposals(charter, [proposal], h.deps).records[0]!;
    expect(first.status).toBe('parked');
    const question = h.routed[0]!.question;
    expect(question.startsWith('Delegate development: https://github.com/owner/repository')).toBe(
      true
    );
    expect(question).toContain('Exact source files: 64; maximum code repairs: 2');
    expect(question).toContain('push, create PR, independent review, merge');
    expect(question).toContain('instead of another per-step human confirmation');
    expect(question.length).toBeLessThanOrEqual(1000);
    const rows = readDotActionLedgerStrict({ rootDir: TEST_ROOT, dotId: charter.dot_id });
    const stored = rows.find((row) => row.action_ref === first.action_ref)!;
    expect(stored.continuous_work?.missions[0]?.development?.source_edit_paths).toEqual(paths);
    expect(h.routed[0]?.accountability?.payloadHash).toBe(stored.admission?.semantic_hash);
    expect(h.routed[0]?.evidence?.[0]).toEqual({
      label: `Full development plan; action ${first.action_ref}; admission SHA-256 ${stored.admission?.semantic_hash}`,
      ref: pathResolver.toRepoRelative(
        pathResolver.rootResolve(`${TEST_ROOT}/${dotStatePath(charter, 'action-ledger.jsonl')}`)
      ),
    });
    const changed: DotProposal = {
      ...proposal,
      continuous_work: {
        ...proposal.continuous_work!,
        missions: [
          {
            ...proposal.continuous_work!.missions[0]!,
            development: {
              ...development,
              source_edit_paths: [...paths.slice(0, 63), 'libs/core/different-last-file.ts'],
            },
          },
        ],
      },
    };
    const second = dispatchDotProposals(charter, [changed], h.deps).records[0]!;
    expect(second.admission?.semantic_hash).not.toBe(first.admission?.semantic_hash);
    expect(h.routed[1]?.evidence?.[0]?.label).toContain(second.admission!.semantic_hash);
  });
  it('explains the binding source of a human decision without raising the gate', () => {
    const h = harness();
    const charter = {
      ...CHARTER,
      decisions: { ...CHARTER.decisions, default_decision: 'approve' as const },
    };
    const { records } = dispatchDotProposals(charter, [PROPOSAL], h.deps);

    expect(records[0]).toMatchObject({
      status: 'parked',
      reason: expect.stringContaining('Charter default'),
    });
    expect(h.routed[0]?.riskReasons).toContainEqual(expect.stringContaining('Charter default'));
  });

  it('admits tenant planning into WorkItems without granting planned external effects', () => {
    const h = harness();
    const { records } = dispatchDotProposals(
      CHARTER,
      [
        {
          ...PROPOSAL,
          objective: 'Classify a request to delete a public service and plan a payment',
          changed_paths: ['AGENTS.md'],
        },
      ],
      h.deps
    );
    expect(h.gateInputs[0]).toMatchObject({ actionId: 'dot_intake_work', tenantSlug: 'acme' });
    expect(h.gateInputs[0].changedPaths).toBeUndefined();
    expect(records[0]).toMatchObject({
      status: 'dispatched',
      admission_only: true,
      gate_action_id: 'dot_intake_work',
    });
    expect(h.items[0].metadata).toMatchObject({
      admission_only: true,
      gate_action_id: 'dot_intake_work',
    });
    expect(h.items[0].metadata).not.toHaveProperty('permit_id');
    expect(h.routed[0].gate.decision).toBe('auto');
  });

  it('does not exceed governed fanout even when batch dispatch uses per-proposal locks', () => {
    const h = harness('auto', { countOpenWorkItems: () => 0 });
    const { records } = dispatchDotProposals(
      {
        ...CHARTER,
        authority: { ...CHARTER.authority, max_concurrent_delegations: 50 },
      },
      Array.from({ length: 11 }, (_, index) => ({ ...PROPOSAL, title: `Task ${index}` })),
      h.deps
    );
    expect(h.items).toHaveLength(10);
    expect(records[10]).toMatchObject({
      status: 'refused',
      reason: 'bounded intake fanout limit reached',
    });
  });

  it('refuses an invalid explicit accountability ref before gate evaluation', () => {
    const h = harness();
    const { records } = dispatchDotProposals(
      {
        ...CHARTER,
        authority: { ...CHARTER.authority, accountability_charter_ref: 'chr-missing' },
      },
      [PROPOSAL],
      h.deps
    );
    expect(records[0].status).toBe('refused');
    expect(records[0].reason).toContain('accountability authority refused');
    expect(h.gateInputs).toHaveLength(0);
  });

  it('delegates an auto action as a WorkItem stamped with the dot actor id', () => {
    const h = harness('auto');
    const { records } = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    expect(records[0].status).toBe('dispatched');
    expect(h.items[0].metadata).toMatchObject({
      dot_id: 'org-ops',
      actor_id: 'dot:org-ops',
      authority_role: 'organization_operator',
    });
    expect(h.items[0].context).toMatchObject({ tenant_slug: 'acme', organization_id: 'acme-team' });
    expect(h.routed[0].requestedBy).toBe('dot:org-ops');
    expect(h.audits.at(-1)).toMatchObject({ agentId: 'dot:org-ops', result: 'completed' });
    expect(h.notes).toHaveLength(0);
  });

  it('makes a dot action on an existing WorkItem its child (D1); other actions stay top-level', () => {
    createWorkItem({
      rootDir: TEST_ROOT,
      itemId: 'issue-acme',
      title: 'Acme Issue',
      description: 'Existing Issue the dot acts on',
      context: { tenant_slug: 'acme', organization_id: 'acme-team' },
    });
    createWorkItem({
      rootDir: TEST_ROOT,
      itemId: 'issue-other',
      title: 'Other tenant Issue',
      description: 'Issue in another tenant',
      context: { tenant_slug: 'other-co' },
    });
    const h = harness('auto');
    dispatchDotProposals(
      CHARTER,
      [
        { ...PROPOSAL, title: 'On the Issue', target: 'work_item:issue-acme' },
        { ...PROPOSAL, title: 'Cross tenant', target: 'work_item:issue-other' },
        { ...PROPOSAL, title: 'On a path', target: 'path:docs/**' },
      ],
      h.deps
    );
    expect(h.items.map((item) => item.title)).toEqual([
      'Scoped Dot work',
      'Scoped Dot work',
      'Scoped Dot work',
    ]);
    // Shared private work retains routing identity while prose stays in the scoped action.
    const byTarget = Object.fromEntries(
      h.items.map((item) => [item.metadata?.target, item.parentItemId])
    );
    expect(byTarget['work_item:issue-acme']).toBe('issue-acme');
    expect(byTarget['work_item:issue-other']).toBeUndefined();
    expect(byTarget['path:docs/**']).toBeUndefined();
  });

  it('raises the gate to the charter default_decision floor', () => {
    const h = harness('auto');
    const charter = { ...CHARTER, decisions: { default_decision: 'notify' as const } };
    const { records } = dispatchDotProposals(charter, [PROPOSAL], h.deps);
    expect(h.gateInputs[0].requestedDecision).toBe('notify');
    // notify without a veto window = fyi: proceeds and tells the operator now.
    expect(records[0].status).toBe('dispatched');
    expect(h.notes[0]).toMatchObject({ event: 'deliverable_ready' });
    expect(h.notes[0].title).toMatch(/^\[dot:org-ops\] started:/);
  });

  it('parks a notify action when the charter declares a veto window', () => {
    const h = harness('auto');
    const charter = {
      ...CHARTER,
      decisions: { default_decision: 'notify' as const, veto_window_minutes: 60 },
    };
    const { records } = dispatchDotProposals(charter, [PROPOSAL], h.deps);
    expect(h.routed[0].gate.vetoWindowMinutes).toBe(60);
    expect(records[0]).toMatchObject({ status: 'parked', request_id: 'req-1' });
    expect(h.items).toHaveLength(0);
  });

  it('never lets a charter shorten the policy veto window', () => {
    const h = harness('notify', {}, { vetoWindowMinutes: 120 });
    const charter = { ...CHARTER, decisions: { veto_window_minutes: 0 } };
    dispatchDotProposals(charter, [PROPOSAL], h.deps);
    expect(h.routed[0].gate.vetoWindowMinutes).toBe(120);
  });

  it('routes notifications to the local inbox unless the charter opts into live delivery', () => {
    expect(dotNotificationRoute(CHARTER)).toEqual({ surface: 'inbox', target: 'dot:org-ops' });
    const live = {
      ...CHARTER,
      notification: { ...CHARTER.notification, delivery_mode: 'live' as const },
    };
    expect(dotNotificationRoute(live)).toEqual({ surface: 'slack', target: 'C-EXEC' });
    const h = harness('approve');
    dispatchDotProposals(live, [PROPOSAL], h.deps);
    expect(h.routed[0].notificationRoute).toEqual({ surface: 'slack', target: 'C-EXEC' });
  });

  it('does not re-dispatch the same proposal within the dedupe window', () => {
    const h = harness('auto');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    const second = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    expect(second.records).toHaveLength(0);
    expect(second.duplicates).toHaveLength(1);
    expect(h.items).toHaveLength(1);
  });
});

describe('dispatchDotProposals — charter bounds', () => {
  it('refuses a work shape outside allowed_execution_shapes before the gate runs', () => {
    const h = harness('auto');
    const { records } = dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, execution_shape: 'mission' }],
      h.deps
    );
    expect(records[0].status).toBe('refused');
    expect(records[0].reason).toMatch(/allowed_execution_shapes/);
    expect(h.gateInputs).toHaveLength(0);
    expect(h.audits[0]).toMatchObject({ result: 'denied' });
  });

  it('refuses task_session before the gate or any operator ask while no executor is configured', () => {
    const h = harness('approve');
    const charter = {
      ...CHARTER,
      authority: {
        ...CHARTER.authority,
        allowed_execution_shapes: ['task_session', 'direct_reply'],
      },
    } as DotCharter;
    const { records } = dispatchDotProposals(
      charter,
      [{ ...PROPOSAL, execution_shape: 'task_session' }],
      h.deps
    );
    expect(records[0].status).toBe('refused');
    expect(records[0].reason).toBe(DOT_TASK_SESSION_UNAVAILABLE_GUIDANCE);
    expect(h.gateInputs).toHaveLength(0);
    expect(h.items).toHaveLength(0);
    // Explicit opt-in: a configured task-session executor lets the declared shape through.
    const opted = harness('auto', { taskSessionExecutorAvailable: true });
    const allowed = dispatchDotProposals(
      charter,
      [{ ...PROPOSAL, execution_shape: 'task_session' }],
      opted.deps
    );
    expect(allowed.records[0].status).toBe('dispatched');
  });

  it('never defaults to task_session: an undeclared charter gets direct_reply only', () => {
    const h = harness('auto');
    const charter = {
      ...CHARTER,
      authority: { authority_role: 'organization_operator' },
    } as DotCharter;
    expect(effectiveDotExecutionShapes(charter)).toEqual(['direct_reply']);
    expect(effectiveDotExecutionShapes(charter, { taskSessionExecutorAvailable: true })).toEqual([
      'direct_reply',
    ]);
    const refused = dispatchDotProposals(
      charter,
      [{ ...PROPOSAL, execution_shape: 'task_session' }],
      h.deps
    );
    expect(refused.records[0].status).toBe('refused');
  });

  it('defaults to direct_reply when the charter declares no shapes', () => {
    const h = harness('auto');
    const charter = {
      ...CHARTER,
      authority: { authority_role: 'organization_operator' },
    };
    const { records } = dispatchDotProposals(
      charter,
      [{ ...PROPOSAL, execution_shape: 'pipeline' }],
      h.deps
    );
    expect(records[0].status).toBe('refused');
  });

  it('counts open WorkItems and parked decisions against max_concurrent_delegations', () => {
    const h = harness('approve', { countOpenWorkItems: () => 1 });
    const first = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    expect(first.records[0].status).toBe('parked');
    const second = dispatchDotProposals(CHARTER, [{ ...PROPOSAL, title: 'Another task' }], h.deps);
    expect(second.records[0].status).toBe('waiting_capacity');
    expect(second.records[0].reason).toMatch(/max_concurrent_delegations 2/);
  });

  it('defaults to 100 configurable slots while preserving explicit charter limits', () => {
    const h = harness();
    const inherited = { ...CHARTER, authority: { authority_role: 'organization_operator' } };
    vi.stubEnv('KYBERION_DOT_MAX_CONCURRENT_DELEGATIONS', '');
    expect(dotDelegationCapacity(inherited, h.deps).cap).toBe(100);
    vi.stubEnv('KYBERION_DOT_MAX_CONCURRENT_DELEGATIONS', '7');
    expect(dotDelegationCapacity(inherited, h.deps).cap).toBe(7);
    expect(dotDelegationCapacity(CHARTER, h.deps).cap).toBe(2);
    for (const invalid of ['0', '-1', 'Infinity', '3.5', '257', 'bad']) {
      vi.stubEnv('KYBERION_DOT_MAX_CONCURRENT_DELEGATIONS', invalid);
      expect(dotDelegationCapacity(inherited, h.deps).cap).toBe(100);
    }
    vi.unstubAllEnvs();
  });

  it('waits at capacity without approval/effects and resumes the exact operation once', () => {
    let open = 2;
    const h = harness('auto', { operationKey: 'wake-capacity', countOpenWorkItems: () => open });
    const waiting = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps).records[0];
    expect(waiting.status).toBe('waiting_capacity');
    expect(h.items).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
    const writes = readDotActionLedger(h.deps).length;
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    expect(readDotActionLedger(h.deps)).toHaveLength(writes);
    expect(settleDotCapacityActions(CHARTER, h.deps)).toEqual([]);
    expect(settleDotCapacityActions({ ...CHARTER, status: 'paused' }, h.deps)).toEqual([]);
    expect(settleDotCapacityActions({ ...CHARTER, scope: { tier: 'public' } }, h.deps)).toEqual([]);
    const conflict = dispatchDotProposals(CHARTER, [{ ...PROPOSAL, objective: 'changed' }], h.deps);
    expect(conflict.records[0].reason).toContain('identity conflict');
    open = 0;
    expect(settleDotCapacityActions({ ...CHARTER, scope: { tier: 'public' } }, h.deps)).toEqual([]);
    expect(
      settleDotCapacityActions(
        {
          ...CHARTER,
          authority: {
            ...CHARTER.authority,
            authority_role: 'other_role',
          },
        },
        h.deps
      )
    ).toEqual([]);
    const resumed = settleDotCapacityActions(CHARTER, h.deps);
    expect(resumed[0]).toMatchObject({ status: 'dispatched', action_ref: waiting.action_ref });
    expect(h.items).toHaveLength(1);
    expect(settleDotCapacityActions(CHARTER, h.deps)).toEqual([]);
    expect(dispatchDotProposals(CHARTER, [PROPOSAL], h.deps).duplicates).toEqual([
      waiting.action_ref,
    ]);
    expect(h.items).toHaveLength(1);
  });

  it('rechecks the current human gate after capacity opens instead of inheriting auto permission', () => {
    let open = 2;
    const h = harness('approve', {
      operationKey: 'wake-capacity-human',
      countOpenWorkItems: () => open,
    });
    const waiting = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps).records[0];
    open = 0;
    expect(settleDotCapacityActions(CHARTER, h.deps)[0]).toMatchObject({
      action_ref: waiting.action_ref,
      status: 'parked',
      request_id: 'req-1',
    });
    expect(h.items).toHaveLength(0);
    expect(h.routed).toHaveLength(1);
    expect(settleDotCapacityActions(CHARTER, h.deps)).toEqual([]);
    expect(h.routed).toHaveLength(1);
  });
});

describe('dot handoff (team coordination)', () => {
  const TARGET: DotCharter = {
    ...CHARTER,
    dot_id: 'repo-guardian',
    title: 'Repo guardian',
    attention: { triggers: [{ kind: 'cron', cron: '0 0 1 1 *', timezone: 'UTC' }] },
    team: { accepts_handoffs_from: ['org-ops'] },
    runtime: { heartbeat_id: 'dot-repo-guardian' },
  };

  it('refuses a handoff to a dot that does not accept it', () => {
    const h = harness('auto', {
      listCharters: () => [CHARTER, { ...TARGET, team: {} }],
    });
    const { records } = dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, action_id: 'dot_handoff', handoff_to: 'repo-guardian' }],
      h.deps
    );
    expect(records[0].status).toBe('refused');
    expect(records[0].reason).toMatch(/does not accept handoffs/);
  });

  it('refuses a handoff to a dot in another tenant', () => {
    const h = harness('auto', {
      listCharters: () => [
        CHARTER,
        { ...TARGET, scope: { ...TARGET.scope, tenant_slug: 'other-tenant' } },
      ],
    });
    const { records } = dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, action_id: 'dot_handoff', handoff_to: 'repo-guardian' }],
      h.deps
    );
    expect(records[0].status).toBe('refused');
    expect(records[0].reason).toMatch(/cross-tenant handoff denied/);
    expect(h.items).toHaveLength(0);
  });

  it('refuses before asking anyone when the tenant cannot take work', () => {
    const h = harness('approve', { assertTenant: undefined });
    const { records } = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    expect(records[0].status).toBe('refused');
    expect(records[0].reason).toMatch(/tenant 'acme' cannot take work: .*has no profile/);
    expect(h.routed).toHaveLength(0);
    expect(h.items).toHaveLength(0);
  });

  it('hands work over and wakes the receiving dot through the inbox', () => {
    const h = harness('auto', {
      listCharters: () => [CHARTER, TARGET],
      appendInbox: (input) => void appendDotInboxEntry(input, { rootDir: TEST_ROOT }),
    });
    const { records } = dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, action_id: 'dot_handoff', handoff_to: 'repo-guardian' }],
      h.deps
    );
    expect(records[0]).toMatchObject({ status: 'dispatched', handoff_to: 'repo-guardian' });
    expect(h.items[0].metadata).toMatchObject({ handoff_to: 'repo-guardian' });
    // The target declares no wake channel, yet an accepted handoff wakes it.
    const due = evaluateDotTriggersDue(TARGET, { rootDir: TEST_ROOT });
    expect(due).toHaveLength(1);
    expect(due[0].key).toMatch(/^wake:/);
    // A dot that does not accept the sender is not woken by the same row.
    const stranger = { ...TARGET, team: { accepts_handoffs_from: ['someone-else'] } };
    expect(evaluateDotTriggersDue(stranger, { rootDir: TEST_ROOT })).toHaveLength(0);
  });
});

describe('dotBoundsPromptLines', () => {
  it('tells the dot its shapes, free slots, and handoff partners', () => {
    const partner = {
      ...CHARTER,
      dot_id: 'repo-guardian',
      team: { accepts_handoffs_from: ['org-ops'] },
    };
    const lines = dotBoundsPromptLines(
      {
        ...CHARTER,
        authority: {
          ...CHARTER.authority,
          allowed_execution_shapes: ['task_session', 'pipeline'],
          allowed_pipelines: ['pipelines/baseline-check.json'],
          max_concurrent_delegations: 2,
        },
      },
      { rootDir: TEST_ROOT, countOpenWorkItems: () => 1, listCharters: () => [CHARTER, partner] }
    );
    expect(lines.join('\n')).toContain('Allowed execution_shape values: pipeline.');
    expect(lines.join('\n')).toContain(
      'Allowed pipeline_ref values: pipelines/baseline-check.json'
    );
    expect(lines.join('\n')).toContain(DOT_TASK_SESSION_UNAVAILABLE_GUIDANCE);
    expect(lines.join('\n')).toContain('Delegation slots free: 1 of 2');
    expect(lines.join('\n')).toContain('accept your handoffs (handoff_to): repo-guardian');
  });

  it('asks for no new proposals when every slot is taken', () => {
    const lines = dotBoundsPromptLines(CHARTER, {
      rootDir: TEST_ROOT,
      countOpenWorkItems: () => 99,
      listCharters: () => [CHARTER],
    });
    expect(lines.join('\n')).toMatch(/slots free: 0 of .*Propose nothing new/s);
    expect(lines.join('\n')).toContain('do not use handoff_to');
  });
});

describe('dispatchDotProposals — action scope and dedupe', () => {
  it('refuses a proposal that names a non-dot policy action', () => {
    const h = harness('auto');
    const { records } = dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, action_id: 'some_low_risk_policy_action' }],
      h.deps
    );
    expect(records[0]).toMatchObject({ status: 'refused' });
    expect(records[0].reason).toMatch(/not a dot action/);
    expect(h.gateInputs).toHaveLength(0);
  });

  it('does not re-ask a declined proposal inside the dedupe window', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('rejected'));
    settleDotParkedActions(CHARTER, h.deps);
    const again = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    expect(again.records).toHaveLength(0);
    expect(again.duplicates).toHaveLength(1);
    expect(h.routed).toHaveLength(1);
  });
});

describe('settleDotParkedActions + learning', () => {
  it('routes personal approval to its owner and resumes only that owner-bound decision', () => {
    const owner = 'kyberion://person/alice';
    vi.stubEnv('KYBERION_NHI_ID', owner);
    try {
      const personal = { ...CHARTER, scope: { tier: 'personal' as const, owner_nhi: owner } };
      const h = harness('approve');
      dispatchDotProposals(personal, [PROPOSAL], h.deps);
      expect(h.routed[0].scope).toMatchObject({ tier: 'personal', nhi_id: owner });
      h.approvals.set('req-1', {
        ...approval('approved'),
        scope: { tier: 'personal', nhi_id: 'kyberion://person/bob' },
      });
      expect(settleDotParkedActions(personal, h.deps)).toEqual([]);
      expect(h.items).toEqual([]);
      h.approvals.set('req-1', {
        ...approval('approved'),
        scope: { tier: 'personal', nhi_id: owner },
      });
      expect(settleDotParkedActions(personal, h.deps)[0].status).toBe('dispatched');
      expect(h.items[0].metadata).toMatchObject({ dot_scope: personal.scope });
      expect(h.routed).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps an approved action parked under current L0 and resumes the same approval when restored', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    const shadow = {
      ...CHARTER,
      autonomy: { initial_level: 'L0' as const, max_level: 'L0' as const },
    };
    const override = dotAutonomyDispositionOverride();
    DOT_DISPOSITION_OVERRIDES.push(override);
    try {
      expect(settleDotParkedActions(shadow, h.deps)).toEqual([]);
      expect(h.items).toEqual([]);
      expect(currentDotActions(CHARTER.dot_id, h.deps)[0].status).toBe('parked');
    } finally {
      DOT_DISPOSITION_OVERRIDES.splice(DOT_DISPOSITION_OVERRIDES.indexOf(override), 1);
    }
    expect(settleDotParkedActions(CHARTER, h.deps)[0].status).toBe('dispatched');
    expect(h.routed).toHaveLength(1);
    expect(h.items).toHaveLength(1);
  });

  it.each(['shadow', 'denied', 'unreadable'])(
    'holds approved work while its current policy is %s without asking again',
    (failure) => {
      const h = harness('approve');
      dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
      h.approvals.set('req-1', approval('approved'));
      const originalGate = h.deps.gate!;
      h.deps.gate = (input) => {
        if (failure === 'unreadable') throw new Error('policy unavailable');
        return gateResult(input, failure === 'denied' ? 'auto' : 'approve', {
          allowed: failure !== 'denied',
          shadow: failure === 'shadow',
        });
      };
      expect(settleDotParkedActions(CHARTER, h.deps)).toEqual([]);
      expect(h.items).toEqual([]);
      expect(currentDotActions(CHARTER.dot_id, h.deps)[0]).toMatchObject({
        status: 'parked',
        reason: expect.stringContaining('current authorization'),
      });
      h.deps.gate = originalGate;
      expect(settleDotParkedActions(CHARTER, h.deps)[0].status).toBe('dispatched');
      expect(h.routed).toHaveLength(1);
    }
  );

  it.each([undefined, { operation_id: 'monthly-close' }])(
    'keeps old operation approval parked after binding removal or change: %j',
    (work_binding) => {
      const h = harness('approve');
      const original = { ...CHARTER, work_binding: { operation_id: 'weekly-report' } };
      dispatchDotProposals(original, [PROPOSAL], h.deps);
      h.approvals.set('req-1', approval('approved'));
      expect(
        settleDotParkedActions({ ...CHARTER, ...(work_binding ? { work_binding } : {}) }, h.deps)
      ).toEqual([]);
      expect(h.items).toEqual([]);
      expect(currentDotActions(CHARTER.dot_id, h.deps)[0].status).toBe('parked');
      expect(readDotFeedback(CHARTER.dot_id, h.deps)).toEqual([]);
    }
  );
  it('executes an approved action and records approval feedback', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    const settled = settleDotParkedActions(CHARTER, h.deps);
    expect(settled[0]).toMatchObject({ status: 'dispatched', work_item_id: 'witem-1' });
    expect(h.items[0].metadata).toMatchObject({ approval_request_id: 'req-1' });
    expect(readDotFeedback('org-ops', { ...h.deps, scope: CHARTER.scope })[0]).toMatchObject({
      outcome: 'approved',
    });
    // Settled once: nothing left to settle.
    expect(settleDotParkedActions(CHARTER, h.deps)).toHaveLength(0);
  });

  it('declines an approved action whose approval separation of duties refuses (no dispatch)', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    // A placeholder decider (no real identity) cannot be proven separate.
    h.approvals.set('req-1', {
      ...approval('approved', 'concierge'),
      id: 'req-1',
      requestedBy: 'dot:org-ops',
      correlationId: 'c',
      channel: 'operator',
    });
    try {
      setSeparationOfDuties(true);
      const settled = settleDotParkedActions(CHARTER, h.deps);
      expect(settled[0]).toMatchObject({ status: 'declined' });
      expect(settled[0].reason).toMatch(/Separation of duties: .*no real decider identity/);
      expect(h.items).toHaveLength(0);
    } finally {
      clearSeparationOfDuties();
    }
  });

  it('declines an approved action whose tenant stopped taking work while it waited', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    h.deps.assertTenant = () => {
      throw new Error('tenant suspended');
    };
    const settled = settleDotParkedActions(CHARTER, h.deps);
    expect(settled[0]).toMatchObject({ status: 'declined' });
    expect(settled[0].reason).toMatch(/no longer in scope: .*tenant suspended/);
    expect(h.items).toHaveLength(0);
  });

  it('declines a rejected action and raises that action to approve next time', () => {
    const rejected: unknown[] = [];
    const h = harness('approve', { feedback: { onRejection: (entry) => rejected.push(entry) } });
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('rejected'));
    const settled = settleDotParkedActions(CHARTER, h.deps);
    expect(settled[0].status).toBe('declined');
    expect(rejected).toHaveLength(1);
    expect(learnedDotDecisionFloor('org-ops', { ...h.deps, scope: CHARTER.scope })).toBe('approve');

    // The gate alone would auto-run it; the learned floor parks it instead.
    const next = harness('auto');
    const { records } = dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, title: 'Tick overdue operations again' }],
      next.deps
    );
    expect(next.gateInputs[0].requestedDecision).toBe('approve');
    expect(records[0].status).toBe('parked');
  });

  it('applies the learned floor to handoffs too (dot-wide)', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('rejected'));
    settleDotParkedActions(CHARTER, h.deps);
    const next = harness('auto', {
      listCharters: () => [
        CHARTER,
        { ...CHARTER, dot_id: 'repo-guardian', team: { accepts_handoffs_from: ['org-ops'] } },
      ],
    });
    dispatchDotProposals(
      CHARTER,
      [{ ...PROPOSAL, action_id: 'dot_handoff', handoff_to: 'repo-guardian' }],
      next.deps
    );
    expect(next.gateInputs[0].requestedDecision).toBe('approve');
  });

  it('lifts a learned floor only after enough human approvals', () => {
    const deps = { rootDir: TEST_ROOT, now: () => new Date('2026-10-04T09:00:00Z') };
    const row = { dot_id: 'org-ops', action_id: 'dot_delegate_work', action_ref: 'a', title: 't' };
    const human = { decided_by: 'user:owner', decided_by_type: 'human' as const };
    recordDotFeedback({ ...row, outcome: 'rejected' }, { ...deps, onRejection: () => {} });
    recordDotFeedback({ ...row, outcome: 'approved', ...human }, deps);
    recordDotFeedback({ ...row, outcome: 'approved', decided_by: VETO_WINDOW_DECIDER }, deps);
    recordDotFeedback(
      { ...row, outcome: 'approved', decided_by: 'agent:x', decided_by_type: 'ai_agent' },
      deps
    );
    recordDotFeedback(
      { ...row, outcome: 'approved', decided_by: 'svc:y', decided_by_type: 'service' },
      deps
    );
    recordDotFeedback({ ...row, outcome: 'approved', ...human }, deps);
    expect(learnedDotDecisionFloor('org-ops', deps)).toBe('approve');
    recordDotFeedback({ ...row, outcome: 'approved', ...human }, deps);
    expect(learnedDotDecisionFloor('org-ops', deps)).toBeUndefined();
  });

  it('treats a vanished approval request as cancelled', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    const settled = settleDotParkedActions(CHARTER, h.deps);
    expect(settled[0]).toMatchObject({ status: 'declined', reason: 'approval request missing' });
  });

  it('expires a decision that waited past the charter limit and frees the slot', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', { ...approval('pending'), id: 'req-1', channel: 'operator' });
    const expired: string[] = [];
    const later = {
      ...h.deps,
      now: () => new Date('2026-10-05T09:00:10Z'),
      expireApproval: (record: ApprovalRequestRecord) => {
        expired.push(record.id);
        return { ...record, status: 'expired' as const };
      },
    };
    // Still inside the 24h default: nothing happens.
    expect(
      settleDotParkedActions(CHARTER, { ...later, now: () => new Date('2026-10-05T08:59:00Z') })
    ).toHaveLength(0);
    const settled = settleDotParkedActions(CHARTER, later);
    expect(expired).toEqual(['req-1']);
    expect(settled[0]).toMatchObject({ status: 'declined', reason: 'approval expired' });
    expect(readDotFeedback('org-ops', { ...later, scope: CHARTER.scope })[0]).toMatchObject({
      outcome: 'expired',
    });
    // Expiry is not a rejection: no learned floor.
    expect(learnedDotDecisionFloor('org-ops', { ...later, scope: CHARTER.scope })).toBeUndefined();
    expect(
      currentDotActions('org-ops', later).filter((row) => row.status === 'parked')
    ).toHaveLength(0);
  });

  it('never lets the charter expiry pre-empt a live veto window', () => {
    const h = harness('approve');
    const short: DotCharter = {
      ...CHARTER,
      decisions: { ...CHARTER.decisions, decision_expiry_minutes: 10 },
    };
    dispatchDotProposals(short, [PROPOSAL], h.deps);
    const live = {
      ...approval('pending'),
      id: 'req-1',
      channel: 'operator',
      veto: { windowMinutes: 60, proceedsAt: '2026-10-06T09:00:00Z' },
    } as ApprovalRequestRecord;
    h.approvals.set('req-1', live);
    const expireApproval = (record: ApprovalRequestRecord) => ({
      ...record,
      status: 'expired' as const,
    });
    const later = { ...h.deps, now: () => new Date('2026-10-05T09:00:00Z'), expireApproval };
    expect(settleDotParkedActions(short, later)).toHaveLength(0);
    // Once the card fell back to a human decision, the charter expiry applies.
    h.approvals.set('req-1', { ...live, veto: { ...live.veto!, fallback: 'undelivered' } });
    expect(settleDotParkedActions(short, later)[0]).toMatchObject({ status: 'declined' });
  });

  it('honors a shorter charter decision_expiry_minutes and the request expiry', () => {
    const h = harness('approve');
    const short: DotCharter = {
      ...CHARTER,
      decisions: { ...CHARTER.decisions, decision_expiry_minutes: 30 },
    };
    dispatchDotProposals(short, [PROPOSAL], h.deps);
    h.approvals.set('req-1', { ...approval('pending'), id: 'req-1', channel: 'operator' });
    const expireApproval = (record: ApprovalRequestRecord) => ({
      ...record,
      status: 'expired' as const,
    });
    const in31 = { ...h.deps, now: () => new Date('2026-10-04T09:31:10Z'), expireApproval };
    expect(settleDotParkedActions(short, in31)[0]).toMatchObject({ status: 'declined' });

    const h2 = harness('approve');
    dispatchDotProposals(CHARTER, [{ ...PROPOSAL, title: 'A different proposal' }], h2.deps);
    h2.approvals.set('req-1', {
      ...approval('pending'),
      id: 'req-1',
      channel: 'operator',
      expiresAt: '2026-10-04T09:05:00Z',
    });
    const in10 = { ...h2.deps, now: () => new Date('2026-10-04T09:10:00Z'), expireApproval };
    expect(settleDotParkedActions(CHARTER, in10)[0]).toMatchObject({ status: 'declined' });
  });

  it('keeps an action parked when the approval store is transiently unreadable', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    const failing = {
      ...h.deps,
      loadApproval: () => {
        throw new Error('EBUSY');
      },
    };
    expect(settleDotParkedActions(CHARTER, failing)).toHaveLength(0);
    expect(readDotFeedback('org-ops', { ...h.deps, scope: CHARTER.scope })).toHaveLength(0);
    expect(currentDotActions('org-ops', h.deps)[0].status).toBe('parked');
  });

  it('declines an approved action whose shape left the charter while it waited', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    const narrowed: DotCharter = {
      ...CHARTER,
      authority: { ...CHARTER.authority, allowed_execution_shapes: ['pipeline'] },
    };
    const settled = settleDotParkedActions(narrowed, h.deps);
    expect(settled[0]).toMatchObject({ status: 'declined' });
    expect(settled[0].reason).toMatch(/no longer in scope/);
    expect(h.items).toHaveLength(0);
  });

  it('reuses the WorkItem and records feedback once when a settlement is retried', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    const parkedRef = currentDotActions('org-ops', h.deps)[0].action_ref;
    // A previous sweep wrote feedback and created the WorkItem, then died
    // before the ledger row advanced past `parked`.
    recordDotFeedback(
      {
        dot_id: 'org-ops',
        action_id: 'dot_delegate_work',
        action_ref: parkedRef,
        outcome: 'approved',
        title: PROPOSAL.title,
        decided_by: 'user:owner',
        decided_by_type: 'human',
      },
      { rootDir: TEST_ROOT, now: h.deps.now }
    );
    const existing = { item_id: 'witem-existing' } as WorkItem;
    const retried = settleDotParkedActions(CHARTER, {
      ...h.deps,
      findWorkItemByActionRef: (ref) => (ref === parkedRef ? existing : undefined),
    });
    expect(retried[0]).toMatchObject({ status: 'dispatched', work_item_id: 'witem-existing' });
    expect(h.items).toHaveLength(0);
    expect(readDotFeedback('org-ops', { ...h.deps, scope: CHARTER.scope })).toHaveLength(1);
  });
});

describe('digest and success signals', () => {
  const DIGEST_CHARTER: DotCharter = {
    ...CHARTER,
    goal: {
      statement: 'No overdue operations.',
      signal_probes: [
        {
          signal: 'state file exists',
          probe: { type: 'file', path: 'state.json', expect: 'exists' },
        },
      ],
    },
    notification: { ...CHARTER.notification, digest_cron: '0 9 * * *' },
  };

  it('measures signals with throttling and reports them in the digest', async () => {
    safeMkdir(TEST_ROOT, { recursive: true });
    safeWriteFile(`${TEST_ROOT}/state.json`, '{}\n');
    const now = new Date('2026-10-04T09:00:10Z');
    const first = await measureDotSuccessSignals(DIGEST_CHARTER, {
      rootDir: TEST_ROOT,
      now: () => now,
    });
    expect(first).toEqual([expect.objectContaining({ healthy: true })]);
    const again = await measureDotSuccessSignals(DIGEST_CHARTER, {
      rootDir: TEST_ROOT,
      now: () => now,
    });
    expect(again).toHaveLength(0);
    const text = composeDotDigest(DIGEST_CHARTER, undefined, { rootDir: TEST_ROOT });
    expect(text).toContain('OK state file exists');
  });

  it('sends the digest once per cron minute', () => {
    const h = harness('auto');
    dispatchDotProposals(DIGEST_CHARTER, [PROPOSAL], h.deps);
    expect(maybeSendDotDigest(DIGEST_CHARTER, h.deps)).toBe(true);
    expect(h.notes.at(-1)).toMatchObject({ event: 'decision_digest' });
    expect(maybeSendDotDigest(DIGEST_CHARTER, h.deps)).toBe(false);
    const offMinute = { ...h.deps, now: () => new Date('2026-10-04T09:01:00Z') };
    expect(maybeSendDotDigest(DIGEST_CHARTER, offMinute)).toBe(false);
  });

  it('housekeeping settles, measures, and digests in one isolated pass', async () => {
    const h = harness('approve');
    dispatchDotProposals(DIGEST_CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    const result = await runDotHousekeeping(DIGEST_CHARTER, h.deps);
    expect(result.settled).toHaveLength(1);
    expect(result.signals).toBe(1);
    expect(result.digest).toBe(true);
    expect(result.errors).toEqual([]);
    expect(currentDotActions('org-ops', h.deps)[0].status).toBe('dispatched');
  });
});

describe('supersedeDotParkedAction', () => {
  const by = { dot_id: 'newcomer', action_ref: 'dact-new-1' };

  it('declines a pending parked action as superseded and expires its card', () => {
    const expired: string[] = [];
    const h = harness('approve', {
      expireApproval: (record) => {
        expired.push(record.id);
        return { ...record, status: 'expired' };
      },
    });
    const parked = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps).records[0];
    h.approvals.set('req-1', { ...approval('pending'), id: 'req-1' } as ApprovalRequestRecord);
    const row = supersedeDotParkedAction(CHARTER, parked.action_ref, by, h.deps);
    expect(row).toMatchObject({ status: 'declined', reason: 'superseded', superseded_by: by });
    expect(expired).toEqual(['req-1']);
  });

  it('never silently overturns a card the operator already approved', () => {
    const h = harness('approve');
    const parked = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps).records[0];
    h.approvals.set('req-1', approval('approved'));
    expect(supersedeDotParkedAction(CHARTER, parked.action_ref, by, h.deps)).toBeUndefined();
    expect(currentDotActions('org-ops', h.deps)[0].status).toBe('parked');
    expect(h.audits.at(-1)).toMatchObject({ operation: 'supersede_skipped', result: 'denied' });
  });
});

describe('admission approval recovery and wake dedupe', () => {
  it('recovers approval-required allowed:false after a valid human decision', () => {
    const h = harness('approve', {}, { allowed: false });
    const create = h.deps.createWorkItem!;
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    h.deps.createWorkItem = () => {
      throw new Error('interrupted before creation');
    };
    expect(settleDotParkedActions(CHARTER, h.deps)[0].status).toBe('admitted');
    h.deps.createWorkItem = create;
    expect(reconcileDotAdmissions(CHARTER, h.deps)[0].status).toBe('dispatched');
    expect(h.items).toHaveLength(1);
  });
  it('binds a pre-upgrade parked row before a crash and recovers it', () => {
    const h = harness('approve', {}, { allowed: false });
    const parked = dispatchDotProposals(CHARTER, [PROPOSAL], h.deps).records[0];
    const { admission: _identity, ...legacy } = parked;
    appendActionRecord(legacy, h.deps);
    h.approvals.set('req-1', approval('approved'));
    const create = h.deps.createWorkItem!;
    h.deps.createWorkItem = () => {
      throw new Error('before creation');
    };
    expect(settleDotParkedActions(CHARTER, h.deps)[0]).toMatchObject({
      status: 'admitted',
      action_ref: parked.action_ref,
      admission: { authority_role: CHARTER.authority.authority_role },
    });
    h.deps.createWorkItem = create;
    expect(reconcileDotAdmissions(CHARTER, h.deps)[0].status).toBe('dispatched');
    expect(h.items).toHaveLength(1);
  });
  it.each(['revoked', 'unavailable'] as const)('holds approved admission after %s', (kind) => {
    const h = harness('approve', {}, { allowed: false });
    dispatchDotProposals(CHARTER, [PROPOSAL], h.deps);
    h.approvals.set('req-1', approval('approved'));
    const create = h.deps.createWorkItem!;
    h.deps.createWorkItem = () => {
      throw new Error('interrupted');
    };
    settleDotParkedActions(CHARTER, h.deps);
    h.deps.createWorkItem = create;
    if (kind === 'revoked') h.approvals.set('req-1', approval('rejected'));
    else
      h.deps.gate = (input) =>
        gateResult(input, 'approve', {
          allowed: false,
          score: Infinity,
          policyVersion: 'unavailable',
        });
    expect(reconcileDotAdmissions(CHARTER, h.deps)[0].status).toBe('admitted');
    expect(h.items).toHaveLength(0);
  });
  it('one unchanged pending proposal across wakes settles into one WorkItem', () => {
    const h = harness('approve');
    const first = dispatchDotProposals(CHARTER, [PROPOSAL], { ...h.deps, operationKey: 'wake-one' })
      .records[0];
    expect(
      dispatchDotProposals(CHARTER, [PROPOSAL], { ...h.deps, operationKey: 'wake-two' }).duplicates
    ).toEqual([first.action_ref]);
    expect(h.routed).toHaveLength(1);
    h.approvals.set('req-1', approval('approved'));
    expect(settleDotParkedActions(CHARTER, h.deps)).toHaveLength(1);
    expect(h.items).toHaveLength(1);
  });
  it('a new wake never re-asks an unchanged recent rejection', () => {
    const h = harness('approve');
    dispatchDotProposals(CHARTER, [PROPOSAL], { ...h.deps, operationKey: 'wake-one' });
    h.approvals.set('req-1', approval('rejected'));
    settleDotParkedActions(CHARTER, h.deps);
    expect(
      dispatchDotProposals(CHARTER, [PROPOSAL], { ...h.deps, operationKey: 'wake-two' }).records
    ).toHaveLength(0);
    expect(h.routed).toHaveLength(1);
  });
});
