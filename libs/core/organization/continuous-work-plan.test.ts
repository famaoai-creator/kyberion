import { compileContinuousMissionDependencies } from './continuous-work-dependencies.js';
import { describe, expect, it } from 'vitest';
import { parseContinuousWorkPlan } from './continuous-work-plan.js';
import { parseContinuousOperationsConfig } from './continuous-operations-policy.js';
import { normalizeDotProposal } from '../dot/dot-proposals.js';
import { dotProposalHash } from '../dot/dot-action-ledger.js';
const mission = {
  key: 'investigate',
  title: 'Investigate errors',
  goal: 'Find cause',
  success_condition: 'Cause verified',
};
const development = {
  cwd: '.',
  repository_url: 'https://github.com/owner/repository',
  source_edit_paths: ['libs/core/example.ts'],
  implementation_task_id: 'execution-implement',
  review_task_id: 'self_review-code-review',
  title: 'fix: restore reliability',
  body_file: 'evidence/pr-body.md',
  max_repairs: 2,
};
describe('continuous managed work plan', () => {
  it('binds the definitions needed by successors in a newly created Project', () => {
    const project = {
      name: 'Incident follow-up',
      summary: 'Repair and verify',
      plan: {
        start_date: '2026-11-01',
        end_date: '2026-12-01',
        milestones: [],
        budget: { currency: 'USD', amount_minor: 100 },
        resources: { member_ids: [], nhi_ids: [], max_parallel: 1 },
      },
    };
    const deliverable = {
      deliverable_id: 'REPORT',
      accepting_actor_id: 'human:owner',
      outcome: {
        outcome_id: 'OUT-REPORT',
        requested_result: 'Deliver report',
        deliverable_kind: 'report',
        success_criteria: ['Report complete'],
        evidence_required: true,
        expected_artifacts: [],
        verification_method: 'human_acceptance',
      },
    };
    const input = {
      kind: 'project',
      missions: [
        { ...mission, deliverable_id: 'REPORT' },
        { ...mission, key: 'verify', depends_on: [mission.key] },
      ],
    };
    expect(() => parseContinuousWorkPlan({ ...input, project })).toThrow('must declare Deliverable REPORT');
    expect(parseContinuousWorkPlan({
      ...input,
      project: { ...project, deliverables: [deliverable] },
    }).project?.deliverables).toEqual([deliverable]);
    expect(() => parseContinuousWorkPlan({
      ...input,
      project: { ...project, deliverables: [deliverable, deliverable] },
    })).toThrow('Duplicate project deliverable ID');
  });

  it('requires project_subgraph for new plans and preserves the admitted legacy shape', () => {
    const ready = { kind: 'mission_group', missions: [mission] };
    expect(() => parseContinuousWorkPlan(ready)).toThrow('Use project_subgraph');
    const legacy = parseContinuousWorkPlan(ready, { readLegacyMissionGroup: true });
    expect(legacy).toEqual(ready);
    expect(parseContinuousWorkPlan({ ...ready, kind: 'project_subgraph' }).kind).toBe('project_subgraph');
  });

  it('refuses development descriptors on unrelated process templates before admission', () => {
    expect(() =>
      parseContinuousWorkPlan({
        kind: 'mission',
        missions: [{ ...mission, development, mission_type: 'operations_report' }],
      })
    ).toThrow('development mission process');
    expect(
      parseContinuousWorkPlan({
        kind: 'mission',
        missions: [{ ...mission, development, mission_type: 'development' }],
      }).missions[0]?.mission_type
    ).toBe('development');
  });
  it('binds Project Grant, Deliverables, merge mode and budget reservation into admission', () => {
    const delivery = {
      grant_id: 'GRT-DELIVERY',
      deliverable_ids: ['release'],
      merge_mode: 'veto_window',
      budget_reservation_minor: 1000,
    };
    const parse = (project_delivery: unknown) =>
      parseContinuousWorkPlan({
        kind: 'mission',
        missions: [{ ...mission, development: { ...development, project_delivery } }],
      });
    const plan = parse(delivery);
    expect(plan.missions[0]?.development?.project_delivery).toEqual(delivery);
    const proposal = normalizeDotProposal({
      title: 'Fix',
      objective: 'Restore',
      execution_shape: 'pipeline',
    });
    expect(dotProposalHash('operator', { ...proposal, continuous_work: plan })).not.toBe(
      dotProposalHash('operator', {
        ...proposal,
        continuous_work: parse({ ...delivery, budget_reservation_minor: 2000 }),
      })
    );
    expect(() => parse({ ...delivery, deliverable_ids: [] })).toThrow(/requires Deliverables/);
    expect(() => parse({ ...delivery, budget_reservation_minor: -1 })).toThrow(
      /budget reservation/
    );
    expect(() => parse({ ...delivery, budget_reservation_minor: 0 })).toThrow(
      /positive budget reservation/
    );
  });

  it('requires one isolated development run while retaining mixed and nondevelopment mission groups', () => {
    const first = { ...mission, development };
    const second = { ...mission, key: 'followup', depends_on: [mission.key] };
    expect(
      parseContinuousWorkPlan({ kind: 'project_subgraph', missions: [first, second] }, {
        readLegacyDependencies: true,
      }).missions
    ).toHaveLength(2);
    expect(() =>
      parseContinuousWorkPlan({
        kind: 'project_subgraph',
        missions: [first, { ...second, development }],
      })
    ).toThrow('one development mission');
    expect(
      parseContinuousWorkPlan({ kind: 'project_subgraph', missions: [
        { ...mission, deliverable_id: 'DEL-INVESTIGATION' }, second,
      ] }).missions
    ).toHaveLength(2);
  });
  it.each(['public', 'confidential', 'personal'] as const)(
    'reaches the development parser through the actual continuous config in %s scope',
    (tier) => {
      const config = parseContinuousOperationsConfig({
        version: '1',
        loop_id: 'development-loop',
        dot_id: 'operator',
        scope: {
          tier,
          organization_id: 'ops',
          project_id: 'development',
          ...(tier === 'confidential' ? { tenant_slug: 'acme' } : {}),
        },
        enabled: false,
        max_proposals_per_run: 1,
        cooldown_seconds: 60,
        sources: [
          { source_id: 'organization', kind: 'organization_metrics', max_age_seconds: 300 },
        ],
        rules: [
          {
            rule_id: 'development',
            source_id: 'organization',
            metric: 'open_incidents',
            operator: 'gt',
            threshold: 0,
            objective_ref: 'reliability',
            title: 'Improve',
            objective: 'Fix the reviewed issue',
            pipeline_ref: 'pipelines/continuous-managed-work.json',
            work_plan: { kind: 'mission', missions: [{ ...mission, development }] },
          },
        ],
      });
      expect(config.rules[0]?.work_plan?.missions[0]?.development).toEqual(development);
    }
  );
  it('binds the bounded development descriptor into the admitted proposal identity', () => {
    const plan = parseContinuousWorkPlan({
      kind: 'mission',
      missions: [{ ...mission, development }],
    });
    expect(plan.missions[0]?.development).toEqual(development);
    const normalized = normalizeDotProposal({
      title: 'Fix',
      objective: 'Restore service',
      execution_shape: 'pipeline',
    });
    const first = dotProposalHash('operator', { ...normalized, continuous_work: plan });
    const changed = parseContinuousWorkPlan({
      kind: 'mission',
      missions: [
        { ...mission, development: { ...development, title: 'Different reviewed effect' } },
      ],
    });
    expect(first).not.toBe(
      dotProposalHash('operator', { ...normalized, continuous_work: changed })
    );
    const factoryPlan = parseContinuousWorkPlan({
      kind: 'mission',
      missions: [{ ...mission, development: { ...development, branch: 'agent/factory-docs-01' } }],
    });
    expect(factoryPlan.missions[0]?.development?.branch).toBe('agent/factory-docs-01');
    expect(first).not.toBe(
      dotProposalHash('operator', { ...normalized, continuous_work: factoryPlan })
    );
  });
  it.each([
    { cwd: '../other-checkout' },
    { cwd: '/other-checkout' },
    { cwd: 'worktree' },
    { source_edit_paths: [] },
    { source_edit_paths: ['libs/core/'] },
    { source_edit_paths: ['libs/core/*.ts'] },
    { source_edit_paths: ['libs/core/../example.ts'] },
    { source_edit_paths: ['libs/core/.git/config'] },
    { source_edit_paths: ['.git/config'] },
    { source_edit_paths: ['active/shared/tmp/code.ts'] },
    { source_edit_paths: ['knowledge/personal/private.ts'] },
    { source_edit_paths: ['libs/core/example.ts', 'libs/core/example.ts'] },
    { source_edit_paths: Array.from({ length: 65 }, (_, index) => `libs/core/file-${index}.ts`) },
    { repository_url: 'https://user:secret@github.com/owner/repository' },
    { repository_url: 'file:///owner/repository' },
    { repository_url: 'https://github.com/owner/repository?token=secret' },
    { body_file: 'evidence/../secret' },
    { body_file: 'knowledge/personal/body.md' },
    { review_task_id: development.implementation_task_id },
    { max_repairs: 4 },
    { max_repairs: -1 },
    { max_repairs: 0.5 },
    { branch: 'main' },
    { branch: 'feature/custom' },
    { branch: 'agent/kyberion-development-extra' },
    { branch: 123 },
    { approved: true },
  ])('rejects unsafe or self-authorizing development inputs: %j', (change) => {
    expect(() =>
      parseContinuousWorkPlan({
        kind: 'mission',
        missions: [{ ...mission, development: { ...development, ...change } }],
      })
    ).toThrow();
  });
  it('compiles a join into stable acceptance and convergence dependencies', () => {
    const graph = compileContinuousMissionDependencies(
      parseContinuousWorkPlan({
        kind: 'project_subgraph',
        missions: [
          { ...mission, deliverable_id: 'DEL-REPORT' },
          {
            ...mission,
            key: 'code',
            development: {
              ...development,
              project_delivery: {
                grant_id: 'GRT-DELIVERY',
                deliverable_ids: ['DEL-CODE'],
                merge_mode: 'veto_window',
                budget_reservation_minor: 1000,
              },
            },
          },
          { ...mission, key: 'join', depends_on: [mission.key, 'code'] },
        ],
      }),
      { [mission.key]: 'MSN-REPORT', code: 'MSN-CODE', join: 'MSN-JOIN' }
    );
    expect(graph.get('join')?.map((edge) => edge.work_dependency)).toEqual([
      { predecessor_item_id: 'mission-ownership:MSN-REPORT', condition: 'accepted', deliverable_id: 'DEL-REPORT' },
      { predecessor_item_id: 'mission-ownership:MSN-CODE', condition: 'accepted_and_converged', deliverable_id: 'DEL-CODE' },
    ]);
  });

  it('accepts a bounded dependency graph and rejects cycles, dangling keys and duplicates', () => {
    const valid = {
      kind: 'project_subgraph',
      missions: [
        { ...mission, deliverable_id: 'DEL-INVESTIGATION' },
        { ...mission, key: 'fix', depends_on: ['investigate'] },
      ],
    };
    expect(parseContinuousWorkPlan(valid).missions).toHaveLength(2);
    expect(() =>
      parseContinuousWorkPlan({
        ...valid,
        missions: [{ ...mission, depends_on: ['fix'] }, valid.missions[1]],
      })
    ).toThrow('Cyclic');
    expect(() =>
      parseContinuousWorkPlan({ ...valid, missions: [{ ...mission, depends_on: ['missing'] }] })
    ).toThrow('Unknown');
    expect(() => parseContinuousWorkPlan({ ...valid, missions: [mission, mission] })).toThrow(
      'Duplicate'
    );
  });
  it('requires an explicit in-scope handoff for a predecessor with multiple development Deliverables', () => {
    const compile = (deliverable_id?: string) => compileContinuousMissionDependencies(
      parseContinuousWorkPlan({
        kind: 'project_subgraph',
        missions: [
          {
            ...mission,
            ...(deliverable_id ? { deliverable_id } : {}),
            development: {
              ...development,
              project_delivery: {
                grant_id: 'GRT-DELIVERY',
                deliverable_ids: ['DEL-CODE', 'DEL-REPORT'],
                merge_mode: 'veto_window',
                budget_reservation_minor: 1000,
              },
            },
          },
          { ...mission, key: 'followup', depends_on: [mission.key] },
        ],
      }),
      { [mission.key]: 'MSN-CODE', followup: 'MSN-FOLLOWUP' }
    );
    expect(() => compile()).toThrow(/requires a single Project Deliverable/);
    expect(() => compile('DEL-OTHER')).toThrow(/requires a single Project Deliverable/);
    expect(compile('DEL-CODE').get('followup')?.[0]?.work_dependency).toMatchObject({
      deliverable_id: 'DEL-CODE',
      condition: 'accepted_and_converged',
    });
  });
  it('requires project data only for project plans and strictly rejects unknown authority fields', () => {
    expect(() => parseContinuousWorkPlan({ kind: 'project', missions: [mission] })).toThrow(
      'project'
    );
    expect(() => parseContinuousWorkPlan({
      kind: 'project', project: { name: 'Unbounded', summary: 'No schedule' }, missions: [mission],
    })).toThrow(/bounded Project plan/);
    expect(() =>
      parseContinuousWorkPlan({ kind: 'mission', missions: [mission], actor: 'user:invented' })
    ).toThrow('unknown');
    expect(() =>
      parseContinuousWorkPlan({ kind: 'mission', missions: [{ ...mission, key: '../escape' }] })
    ).toThrow();
  });
  it('model normalization strips managed authority and dedupe hashes bind trusted plans', () => {
    const proposal = {
      title: 'Investigate',
      objective: 'Fix failures',
      execution_shape: 'pipeline',
      continuous_work: { kind: 'mission', missions: [mission] },
    };
    const normalized = normalizeDotProposal(proposal);
    expect(normalized.continuous_work).toBeUndefined();
    const trusted = {
      ...normalized,
      continuous_work: parseContinuousWorkPlan(proposal.continuous_work),
    };
    expect(dotProposalHash('operator', normalized)).not.toBe(dotProposalHash('operator', trusted));
    expect(dotProposalHash('operator', trusted)).not.toBe(
      dotProposalHash('operator', {
        ...trusted,
        continuous_work: {
          ...trusted.continuous_work,
          missions: [{ ...mission, goal: 'Different effect' }],
        },
      })
    );
  });
});
