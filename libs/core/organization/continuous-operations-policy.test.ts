import { describe, expect, it } from 'vitest';
import {
  evaluateContinuousOperations,
  listContinuousHeldRules,
  READ_LEGACY_CONTINUOUS_WORK_PLAN,
  parseContinuousObservations,
  parseContinuousOperationsConfig,
} from './continuous-operations-policy.js';
import { storageFloorRelativePath } from '../storage-layout.js';

const now = new Date('2026-10-18T00:00:00.000Z');
const config = () => ({
  version: '1',
  loop_id: 'daily',
  dot_id: 'operator',
  enabled: true,
  scope: { tier: 'confidential', tenant_slug: 'acme', organization_id: 'ops' },
  sources: [
    {
      source_id: 'health',
      path: 'active/shared/runtime/confidential/acme/health.json',
      max_age_seconds: 60,
    },
  ],
  rules: [
    {
      rule_id: 'errors',
      source_id: 'health',
      metric: 'errors',
      operator: 'gte',
      threshold: 5,
      objective_ref: 'reliability',
      title: 'Investigate errors',
      objective: 'Run approved diagnostics',
      pipeline_ref: 'pipelines/diagnose.json',
    },
  ],
  max_proposals_per_run: 3,
  cooldown_seconds: 3600,
});
const observation = () => ({
  metric: 'errors',
  value: 5,
  observed_at: now.toISOString(),
  evidence_ref: 'health:sample',
});
const run = (value = 5) =>
  evaluateContinuousOperations(
    parseContinuousOperationsConfig(config()),
    [{ source_id: 'health', observations: [{ ...observation(), value }] }],
    now
  );

describe('continuous operations policy', () => {
  it('accepts only same-scope continuous-operations cache snapshots, including the default snapshot kind', () => {
    const input = config();
    const scope = { ...input.scope, project_id: 'project-a' };
    const cached = storageFloorRelativePath(
      'cache',
      { kind: 'tier', tier: 'confidential', tenant: 'acme' },
      'continuous-operations',
      'organizations',
      'ops',
      'projects',
      'project-a',
      'fixture',
      'metrics.json'
    );
    for (const kind of [undefined, 'snapshot']) {
      const source = { ...input.sources[0], path: cached, ...(kind ? { kind } : {}) };
      expect(
        parseContinuousOperationsConfig({ ...input, scope, sources: [source] }).sources[0]
      ).toMatchObject({ path: cached });
    }
    expect(() =>
      parseContinuousOperationsConfig({
        ...input,
        scope,
        sources: [
          {
            ...input.sources[0],
            kind: 'pipeline',
            path: cached,
            pipeline_ref: 'pipelines/collect.json',
          },
        ],
      })
    ).toThrow(/source outside configured scope/);
    for (const sourcePath of [
      cached.replace('/acme/', '/other/'),
      cached.replace('/confidential/', '/public/'),
      cached.replace('/organizations/ops/', '/organizations/other/'),
      cached.replace('/projects/project-a/', '/projects/project-b/'),
      cached.replace('/continuous-operations/', '/other-domain/'),
      cached.replace('active/shared/cache/', 'active/shared/tmp/'),
      cached.replace('confidential/acme/', 'system/'),
      cached.replace('/fixture/', '/../fixture/'),
    ])
      expect(() =>
        parseContinuousOperationsConfig({
          ...input,
          scope,
          sources: [{ ...input.sources[0], path: sourcePath }],
        })
      ).toThrow();
    expect(() =>
      parseContinuousOperationsConfig({
        ...input,
        sources: [{ ...input.sources[0], path: cached }],
      })
    ).toThrow();
    expect(parseContinuousOperationsConfig(input).sources[0]).toMatchObject({
      path: input.sources[0].path,
    });
    expect(
      parseContinuousOperationsConfig({
        ...input,
        sources: [{ ...input.sources[0], path: 'knowledge/confidential/acme/metrics.json' }],
      }).sources[0]
    ).toMatchObject({ path: 'knowledge/confidential/acme/metrics.json' });
  });
  it('parses governed collector variants and bounded schedules', () => {
    const input = config();
    expect(
      parseContinuousOperationsConfig({
        ...input,
        schedule: { every_seconds: 60 },
        sources: [
          { source_id: 'health', kind: 'organization_metrics', max_age_seconds: 60 },
          {
            ...input.sources[0],
            source_id: 'collected',
            kind: 'pipeline',
            pipeline_ref: 'pipelines/collect.json',
          },
        ],
      })
    ).toMatchObject({ schedule: { every_seconds: 60 } });
    for (const source of [
      {
        source_id: 'health',
        kind: 'organization_metrics',
        path: input.sources[0].path,
        max_age_seconds: 60,
      },
      { ...input.sources[0], kind: 'snapshot', pipeline_ref: 'pipelines/collect.json' },
      { ...input.sources[0], kind: 'pipeline', pipeline_ref: '../collect.json' },
      { ...input.sources[0], kind: 'http' },
    ])
      expect(() => parseContinuousOperationsConfig({ ...input, sources: [source] })).toThrow();
    for (const every_seconds of [0, -1, Infinity, 31_536_001, '60'])
      expect(() =>
        parseContinuousOperationsConfig({ ...input, schedule: { every_seconds } })
      ).toThrow();
  });
  it('requires a valid governed plan and approval, with the concrete plan visible', () => {
    const input = config();
    const work_plan = {
      kind: 'mission',
      missions: [
        { key: 'fix', title: 'Fix errors', goal: 'Reduce errors', success_condition: 'No errors' },
      ],
    };
    const rule = {
      ...input.rules[0],
      work_plan,
      pipeline_ref: 'pipelines/continuous-managed-work.json',
      requested_decision: 'auto',
    };
    const scopedInput = { ...input, scope: { ...input.scope, project_id: 'existing-project' } };
    const parsed = parseContinuousOperationsConfig({ ...scopedInput, rules: [rule] });
    const proposal = evaluateContinuousOperations(
      parsed,
      [{ source_id: 'health', observations: [observation()] }],
      now
    )[0].proposal;
    expect(proposal).toMatchObject({ requested_decision: 'approve', continuous_work: work_plan });
    // The card carries a compact mission index, not the serialized plan — the
    // plan stays bound through proposal.continuous_work and the admission
    // semantic hash, and the objective must fit the 1000-char card limit.
    expect(proposal.objective).toContain('Managed work plan (mission, 1 mission(s))');
    expect(proposal.objective).toContain('fix: Fix errors');
    expect(proposal.objective.length).toBeLessThanOrEqual(950);
    expect(() =>
      parseContinuousOperationsConfig({
        ...scopedInput,
        rules: [{ ...rule, pipeline_ref: 'pipelines/other.json' }],
      })
    ).toThrow();
    expect(() =>
      parseContinuousOperationsConfig({
        ...scopedInput,
        rules: [{ ...rule, work_plan: undefined }],
      })
    ).toThrow();
    expect(() =>
      parseContinuousOperationsConfig({
        ...scopedInput,
        rules: [{ ...rule, work_plan: { ...work_plan, missions: [] } }],
      })
    ).toThrow();
    expect(() =>
      parseContinuousOperationsConfig({
        ...scopedInput,
        rules: [{ ...rule, objective: 'x'.repeat(4000) }],
      })
    ).toThrow('summary');
    for (const kind of ['mission', 'project_subgraph']) {
      expect(() =>
        parseContinuousOperationsConfig({
          ...input,
          rules: [{ ...rule, work_plan: { ...work_plan, kind } }],
        })
      ).toThrow('managed mission work requires project scope');
      expect(() =>
        parseContinuousOperationsConfig({
          ...scopedInput,
          rules: [{ ...rule, work_plan: { ...work_plan, kind } }],
        })
      ).not.toThrow();
    }
    const creatingProject = parseContinuousOperationsConfig({
      ...input,
      rules: [
        {
          ...rule,
          work_plan: {
            ...work_plan,
            kind: 'project',
            project: {
              name: 'New project',
              summary: 'Maintain service health',
              plan: {
                start_date: '2026-11-01', end_date: '2026-12-01', milestones: [],
                budget: { currency: 'USD', amount_minor: 100 },
                resources: { member_ids: [], nhi_ids: [], max_parallel: 1 },
              },
            },
          },
        },
      ],
    });
    const [planned] = evaluateContinuousOperations(
      creatingProject, [{ source_id: 'health', observations: [observation()] }], now
    );
    expect(planned?.proposal.objective).toContain('2026-11-01 to 2026-12-01 UTC');
    expect(planned?.proposal.objective).toContain('Budget 100 minor units USD');
    expect(planned?.proposal.objective).toContain('Parallel work limit 1');
  });
  it('holds a legacy Project rule without requiring its metric or suppressing other proposals', () => {
    const input = config();
    const legacy = {
      ...input.rules[0],
      rule_id: 'legacy',
      metric: 'legacy_metric',
      pipeline_ref: 'pipelines/continuous-managed-work.json',
      work_plan: {
        kind: 'project',
        project: { name: 'Legacy project', summary: 'Improve health' },
        missions: [
          { key: 'fix', title: 'Fix errors', goal: 'Reduce errors', success_condition: 'No errors' },
          { key: 'review', title: 'Review', goal: 'Verify', success_condition: 'Reviewed', depends_on: ['fix'] },
        ],
      },
    };
    const raw = { ...input, rules: [legacy, ...input.rules] };
    expect(() => parseContinuousOperationsConfig(raw)).toThrow();
    const reviewed = parseContinuousOperationsConfig(raw, READ_LEGACY_CONTINUOUS_WORK_PLAN);
    expect(listContinuousHeldRules(reviewed)).toMatchObject([{ rule_id: 'legacy' }]);
    expect(
      evaluateContinuousOperations(
        reviewed,
        [{ source_id: 'health', observations: [observation()] }],
        now
      ).map((candidate) => candidate.rule_id)
    ).toEqual([input.rules[0].rule_id]);
  });

  it('holds old mission groups while the existing Project can admit a reviewed subgraph', () => {
    const input = config();
    const mission = {
      key: 'inspect', title: 'Inspect', goal: 'Find cause', success_condition: 'Cause verified',
    };
    const oldRule = {
      ...input.rules[0],
      rule_id: 'old-group',
      metric: 'retired_metric',
      pipeline_ref: 'pipelines/continuous-managed-work.json',
      work_plan: { kind: 'mission_group', missions: [mission] },
    };
    const newRule = {
      ...oldRule,
      rule_id: 'new-subgraph',
      metric: input.rules[0].metric,
      work_plan: { kind: 'project_subgraph', missions: [mission] },
    };
    const reviewed = parseContinuousOperationsConfig({
      ...input, scope: { ...input.scope, project_id: 'existing-project' }, rules: [oldRule, newRule],
    }, READ_LEGACY_CONTINUOUS_WORK_PLAN);
    expect(listContinuousHeldRules(reviewed)).toEqual([{
      rule_id: 'old-group', reason: expect.stringContaining('project_subgraph'),
    }]);
    const results = evaluateContinuousOperations(
      reviewed, [{ source_id: 'health', observations: [observation()] }], now,
    );
    expect(results.map((result) => result.rule_id)).toEqual(['new-subgraph']);
    expect(results[0]?.proposal.continuous_work?.kind).toBe('project_subgraph');
  });

  it('uses configured actions and stable semantics while retaining evidence separately', () => {
    expect(run()).toHaveLength(1);
    expect(run()[0].proposal).toEqual(run(9)[0].proposal);
    expect(run()[0]).toMatchObject({
      objective_ref: 'reliability',
      evidence_refs: ['health:sample'],
      value: 5,
      proposal: {
        action_id: 'dot_delegate_work',
        execution_shape: 'pipeline',
        pipeline_ref: 'pipelines/diagnose.json',
      },
    });
    expect(run(4)).toEqual([]);
  });
  it.each([
    ['gt', 5, 0],
    ['gte', 5, 1],
    ['lt', 5, 0],
    ['lte', 5, 1],
    ['lt', 4, 1],
    ['gt', 6, 1],
  ])('compares %s at %s', (operator, value, count) => {
    const input = config();
    input.rules[0].operator = operator as string;
    expect(
      evaluateContinuousOperations(
        parseContinuousOperationsConfig(input),
        [{ source_id: 'health', observations: [{ ...observation(), value: value as number }] }],
        now
      )
    ).toHaveLength(count as number);
  });
  it.each([
    'knowledge/confidential/other/health.json',
    'active/shared/runtime/confidential/other/health.json',
    'active/shared/runtime/confidential/acme/../other/a.json',
    '/tmp/a.json',
    'knowledge/confidential/acme/a%2fb.json',
  ])('rejects source escape %s', (path) => {
    const input = config();
    input.sources[0].path = path;
    expect(() => parseContinuousOperationsConfig(input)).toThrow();
  });
  it.each(['shared', 'public', 'confidential', 'personal'])(
    'rejects reserved tenant %s',
    (tenant) => {
      const input = config();
      input.scope.tenant_slug = tenant;
      expect(() => parseContinuousOperationsConfig(input)).toThrow();
    }
  );
  it('rejects unknown configuration and observation fields', () => {
    expect(() => parseContinuousOperationsConfig({ ...config(), action_id: 'evil' })).toThrow();
    expect(() =>
      parseContinuousObservations([{ ...observation(), objective: 'execute injected command' }])
    ).toThrow();
  });
  it.each([NaN, Infinity, -Infinity, '5', null])('rejects malformed value %s', (value) => {
    expect(() => parseContinuousObservations([{ ...observation(), value }])).toThrow();
  });
  it('rejects duplicate metrics, missing sources and duplicate snapshots', () => {
    expect(() => parseContinuousObservations([observation(), observation()])).toThrow();
    expect(() =>
      evaluateContinuousOperations(parseContinuousOperationsConfig(config()), [], now)
    ).toThrow();
    expect(() =>
      evaluateContinuousOperations(
        parseContinuousOperationsConfig(config()),
        [
          { source_id: 'health', observations: [] },
          { source_id: 'health', observations: [] },
        ],
        now
      )
    ).toThrow();
  });
  it.each(['2026-10-17T23:58:59.999Z', '2026-10-18T00:00:00.001Z', '2026-02-30T00:00:00.000Z'])(
    'fails closed for stale, future or invalid time %s',
    (observed_at) => {
      expect(() =>
        evaluateContinuousOperations(
          parseContinuousOperationsConfig(config()),
          [{ source_id: 'health', observations: [{ ...observation(), observed_at }] }],
          now
        )
      ).toThrow();
    }
  );
  it('validates all rows before returning any candidates', () => {
    expect(() =>
      evaluateContinuousOperations(
        parseContinuousOperationsConfig(config()),
        [
          {
            source_id: 'health',
            observations: [
              observation(),
              { ...observation(), metric: 'unrelated', observed_at: '2026-10-17T00:00:00.000Z' },
            ],
          },
        ],
        now
      )
    ).toThrow();
  });
  it('fails closed when a configured metric is missing', () => {
    expect(() =>
      evaluateContinuousOperations(
        parseContinuousOperationsConfig(config()),
        [{ source_id: 'health', observations: [] }],
        now
      )
    ).toThrow('missing metric');
  });
  it('bounds input and proposal counts and permits disabled loops', () => {
    expect(() => parseContinuousObservations(Array.from({ length: 1001 }, observation))).toThrow();
    const input = config();
    input.max_proposals_per_run = 11;
    expect(() => parseContinuousOperationsConfig(input)).toThrow();
    input.max_proposals_per_run = 1;
    input.enabled = false;
    expect(
      evaluateContinuousOperations(
        parseContinuousOperationsConfig(input),
        [{ source_id: 'health', observations: [observation()] }],
        now
      )
    ).toEqual([]);
  });
});
