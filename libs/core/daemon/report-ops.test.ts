import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryPromotionCandidate } from '../knowledge/memory-promotion-queue.js';
import {
  buildTaskRoutingSamples,
  runKnowledgeValidationSweep,
  runTaskModelRoutingSummary,
  writeTaskRoutingSummary,
} from './report-ops.js';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeReadFile, safeRmSync, safeWriteFile } from '../secure-io.js';
import { resetCurrentScope } from '../scope-context.js';

describe('runKnowledgeValidationSweep', () => {
  const root = pathResolver.sharedTmp(`knowledge-validation-sweep/${process.pid}`);
  const queuePath = `${root}/promotion-queue.jsonl`;
  const envKey = 'KYBERION_MEMORY_QUEUE_PATH';
  let originalQueuePath: string | undefined;

  beforeEach(() => {
    originalQueuePath = process.env[envKey];
    process.env[envKey] = queuePath;
    safeRmSync(root, { recursive: true, force: true });
    safeMkdir(root, { recursive: true });
  });

  afterEach(() => {
    safeRmSync(root, { recursive: true, force: true });
    if (originalQueuePath === undefined) delete process.env[envKey];
    else process.env[envKey] = originalQueuePath;
  });

  it('reports legacy records and only exposes the requested tenant', () => {
    const tenantCandidate = createMemoryPromotionCandidate({
      candidateId: 'MEM-TENANT-A',
      sourceType: 'incident',
      sourceRef: 'heuristic:tenant-a',
      proposedMemoryKind: 'heuristic',
      summary: 'tenant a lesson',
      evidenceRefs: ['knowledge/confidential/tenant-a/lesson.md'],
      sensitivityTier: 'confidential',
      scope: { tier: 'confidential', tenant_slug: 'tenant-a' },
    });
    const tenantB = createMemoryPromotionCandidate({
      candidateId: 'MEM-TENANT-B',
      sourceType: 'incident',
      sourceRef: 'heuristic:tenant-b',
      proposedMemoryKind: 'heuristic',
      summary: 'tenant b lesson',
      evidenceRefs: ['knowledge/confidential/tenant-b/lesson.md'],
      sensitivityTier: 'confidential',
      scope: { tier: 'confidential', tenant_slug: 'tenant-b' },
    });
    const legacy = createMemoryPromotionCandidate({
      candidateId: 'MEM-LEGACY',
      sourceType: 'incident',
      sourceRef: 'heuristic:legacy',
      proposedMemoryKind: 'heuristic',
      summary: 'legacy lesson',
      evidenceRefs: ['knowledge/product/legacy.md'],
      sensitivityTier: 'confidential',
    });
    safeWriteFile(
      queuePath,
      [tenantCandidate, tenantB, legacy].map(JSON.stringify).join('\n') + '\n'
    );

    const result = runKnowledgeValidationSweep({
      scope: { tier: 'confidential', tenant_slug: 'tenant-a' },
    });

    expect(result.status).toBe('ok');
    expect(result.promotion_queue.visible_count).toBe(1);
    expect(result.promotion_queue.scoped_count).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it('marks unscoped queue records as attention for an operator review', () => {
    const legacy = createMemoryPromotionCandidate({
      candidateId: 'MEM-LEGACY-ATTENTION',
      sourceType: 'incident',
      sourceRef: 'heuristic:legacy-attention',
      proposedMemoryKind: 'heuristic',
      summary: 'legacy lesson',
      evidenceRefs: ['knowledge/product/legacy.md'],
      sensitivityTier: 'confidential',
    });
    safeWriteFile(queuePath, `${JSON.stringify(legacy)}\n`);

    const result = runKnowledgeValidationSweep();

    expect(result.status).toBe('ok');
    expect(result.promotion_queue.legacy_unscoped_count).toBe(1);
    expect(result.findings).toEqual([
      expect.objectContaining({
        code: 'legacy_unscoped_candidate',
        severity: 'warning',
      }),
    ]);
  });

  it('rejects report input and output paths outside the repository root', () => {
    expect(() =>
      runTaskModelRoutingSummary({ task_events_path: '../../outside-events.jsonl' })
    ).toThrow('[RESOURCE_PATH_SCOPE]');
    expect(() =>
      writeTaskRoutingSummary({ samples: [], rows: [], outputPath: '../../outside-report.json' })
    ).toThrow('[RESOURCE_PATH_SCOPE]');
  });

  it('rejects a task event stream path replaced by a directory', () => {
    const directoryPath = pathResolver.sharedTmp(`report-ops-directory-${process.pid}.jsonl`);
    safeMkdir(directoryPath, { recursive: true });
    try {
      expect(() => runTaskModelRoutingSummary({ task_events_path: directoryPath })).toThrow(
        '[REPORT_OPS_RESOURCE] event stream must be a regular file'
      );
    } finally {
      safeRmSync(directoryPath, { recursive: true, force: true });
    }
  });

  it('diagnoses missing explicit inputs and checks the custody of a supplied diagnostic file before reading its rows', async () => {
    const scopes = await import('../reasoning/model-performance-scope.js');
    const active = vi
      .spyOn(scopes, 'activeModelPerformanceScope')
      .mockReturnValue({ tier: 'public' });
    const filename = pathResolver.sharedTmp(
      'public/fixture-tenant/report-custody-' + process.pid + '.jsonl'
    );
    const systemStream = pathResolver.sharedTmp('system/report-custody-' + process.pid + '.jsonl');
    try {
      expect(() => runTaskModelRoutingSummary({ task_events_path: filename + '.absent' })).toThrow(
        'requested event stream was not found'
      );
      safeWriteFile(filename, JSON.stringify({ agent_id: 'worker' }) + '\n', { mkdir: true });
      expect(() => runTaskModelRoutingSummary({ supervisor_events_path: filename })).toThrow(
        'outside the active scope'
      );
      active.mockReturnValue({ tier: 'public', tenant_slug: 'fixture-tenant' });
      expect(runTaskModelRoutingSummary({ supervisor_events_path: filename }).rows).toEqual([]);
      safeWriteFile(systemStream, '{}\n', { mkdir: true });
      expect(() => runTaskModelRoutingSummary({ supervisor_events_path: systemStream })).toThrow(
        'use a diagnostic storage floor for the active scope'
      );
    } finally {
      active.mockRestore();
      safeRmSync(filename, { force: true });
      safeRmSync(systemStream, { force: true });
    }
  });

  it('reads the authoritative mission-local issue and returns only reporting scope in an export', async () => {
    const mission = 'MSN-ROUTING-LOCAL-ISSUE';
    const dir = pathResolver.sharedTmp('routing-local-issue-' + process.pid);
    const scopes = await import('../reasoning/model-performance-scope.js');
    const owners = await import('../governance/owner-scope.js');
    const active = vi.spyOn(scopes, 'activeModelPerformanceScope').mockReturnValue({
      tier: 'public',
      mission_id: mission,
      viewer_principal: 'internal-viewer',
    });
    const owner = vi.spyOn(scopes, 'resolveModelReportMissionOwner').mockReturnValue({
      owner: { kind: 'mission', id: mission },
      tier: 'public',
      tenant: owners.SHARED_TENANT,
      dir,
    });
    try {
      const hint = { model_id: 'planned', tier: 'small', effort: 'low' };
      safeWriteFile(
        dir + '/coordination/events/task-events.jsonl',
        JSON.stringify({
          event_type: 'task_issued',
          mission_id: mission,
          task_id: 'test-item',
          agent_id: 'worker',
          team_role: 'implementer',
          scope: { tier: 'public', mission_id: mission },
          payload: { task_model_hint: hint },
        }) + '\n',
        { mkdir: true }
      );
      const result = runTaskModelRoutingSummary({ output_path: dir + '/summary.json' });
      expect(result.samples).toMatchObject([{ planned_model_id: 'planned', rework_count: null }]);
      expect(owner).toHaveBeenCalledWith(mission, { tenant: owners.SHARED_TENANT, tier: 'public' });
      const saved = JSON.parse(String(safeReadFile(dir + '/summary.json', { encoding: 'utf8' })));
      expect(saved.scope).toEqual({ tier: 'public', mission_id: mission });
      expect(saved.scope).toEqual(result.scope);
      const journal = dir + '/coordination/events/task-events.jsonl';
      const before = safeReadFile(journal);
      expect(() => runTaskModelRoutingSummary({ output_path: journal })).toThrow(
        'output path must differ'
      );
      expect(safeReadFile(journal)).toEqual(before);
      owner.mockReturnValue({
        owner: { kind: 'mission', id: mission },
        tier: 'public',
        tenant: owners.SHARED_TENANT,
        dir,
        archived: true,
      });
      expect(() => runTaskModelRoutingSummary({ output_path: dir + '/summary.json' })).toThrow(
        'archived mission evidence is read-only'
      );
      expect(runTaskModelRoutingSummary().samples).toEqual(result.samples);
    } finally {
      active.mockRestore();
      owner.mockRestore();
      safeRmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps observations from different sessions separate when legacy correlation IDs coincide', () => {
    const event = {
      agent_id: 'worker',
      mission_id: 'MSN-REPORT',
      task_id: 'same',
      team_role: 'qa',
      correlation_id: 'same',
    };
    const issue = {
      ...event,
      event_type: 'task_issued',
      scope: { tier: 'public', session_id: 'first' },
      payload: { task_model_hint: { tier: 'large', effort: 'high', model_id: 'planned' } },
    };
    const result = {
      ...event,
      decision: 'agent_runtime_ask_completed',
      scope: { tier: 'public', session_id: 'second' },
      model_id: 'actually-served',
      model_identity_source: 'provider_reported',
    };
    expect(buildTaskRoutingSamples([issue], [result])).toMatchObject([
      { status: 'issued', rework_count: null, actual_model_id: undefined },
    ]);
    const first = {
      ...result,
      scope: issue.scope,
      task_model_hint: issue.payload.task_model_hint,
      routing_attempt_id: 'attempt-1',
    };
    expect(
      buildTaskRoutingSamples(
        [],
        [first, { ...first, scope: result.scope, routing_attempt_id: 'attempt-2' }]
      ).map((sample) => sample.rework_count)
    ).toEqual([0, 1]);
  });

  it('reads quality from the authorized owner partition and rejects broader mission selections', async () => {
    const scopes = await import('../reasoning/model-performance-scope.js');
    const performance = await import('../reasoning/model-performance-index.js');
    const mission = 'MSN-QUALITY-REPORT';
    const identity = vi
      .spyOn(scopes, 'activeModelPerformanceScope')
      .mockReturnValue({ tier: 'confidential', tenant_slug: 'tenant-a', mission_id: mission });
    const owner = vi.spyOn(scopes, 'resolveModelReportMissionOwner').mockReturnValue({
      owner: { kind: 'mission', id: mission },
      tier: 'confidential',
      tenant: 'tenant-a',
      dir: pathResolver.sharedTmp('quality-report-fixture'),
    });
    const projection = vi.spyOn(performance, 'loadScopedModelPerformanceIndex').mockReturnValue({
      'm|implementer': {
        samples: 3,
        success: 3,
        review: 0,
        blocked: 0,
        success_rate: 1,
        feedback_samples: 2,
        average_rating: 5,
      },
    });
    const taskStream = pathResolver.sharedTmp(
      'quality-report-fixture/coordination/events/task-events.jsonl'
    );
    const runtimeStream = pathResolver.shared(
      'observability/mission-control/agent-runtime-supervisor-events-2000-01-01.jsonl'
    );
    try {
      const output = runTaskModelRoutingSummary({
        mission_id: mission,
      });
      const weekly = JSON.parse(
        String(
          safeReadFile(pathResolver.knowledge('product/pipeline-templates/weekly-review.json'), {
            encoding: 'utf8',
          })
        )
      );
      const weeklyStep = weekly.steps.find(
        (step: { op: string }) => step.op === 'system:summarize_task_model_routing'
      );
      expect(weeklyStep.params.output_path).toBeUndefined();
      expect(runTaskModelRoutingSummary(weeklyStep.params)).toMatchObject({
        samples: expect.any(Array),
        rows: expect.any(Array),
      });
      expect(projection).toHaveBeenCalledTimes(1);
      expect(projection).toHaveBeenCalledWith(
        {
          tier: 'confidential',
          tenant_slug: 'tenant-a',
          mission_id: mission,
        },
        { mission_id: mission }
      );
      expect(output.quality?.history_scope).toBe('mission');
      expect(output.quality?.by_model_role['m|implementer']).toMatchObject({
        samples: 3,
        feedback_samples: 2,
        quality_score: 1,
        enough_evidence: true,
      });
      expect(() => runTaskModelRoutingSummary({ mission_id: 'MSN-FOREIGN' })).toThrow(
        'active mission'
      );
      expect(owner).toHaveBeenCalledWith(mission, { tenant: 'tenant-a', tier: 'confidential' });
      expect(() =>
        runTaskModelRoutingSummary({
          mission_id: mission,
          task_events_path: pathResolver.sharedTmp('foreign/coordination/events/task-events.jsonl'),
        })
      ).toThrow('selected mission or shared task event stream');
      expect(() =>
        runTaskModelRoutingSummary({
          mission_id: mission,
          supervisor_events_path: pathResolver.sharedTmp('agent-runtime-supervisor-events.jsonl'),
        })
      ).toThrow('managed supervisor event stream');
      expect(projection).toHaveBeenCalledTimes(1);
      expect(() =>
        runTaskModelRoutingSummary({
          mission_id: mission,
          task_events_path: taskStream,
          supervisor_events_path: runtimeStream,
          output_path: pathResolver.sharedTmp('unscoped-report.json'),
        })
      ).toThrow('output path in the selected mission');
      identity.mockReturnValue({
        tier: 'confidential',
        tenant_slug: 'tenant-a',
        mission_id: mission,
        task_id: 'only-task',
      });
      expect(runTaskModelRoutingSummary({ mission_id: mission }).quality?.history_scope).toBe(
        'task'
      );
      expect(projection).toHaveBeenLastCalledWith(expect.anything(), {
        mission_id: mission,
        task_id: 'only-task',
      });
      identity.mockReturnValue({
        tier: 'confidential',
        tenant_slug: 'tenant-a',
        mission_id: mission,
        session_id: 'only-session',
      });
      expect(runTaskModelRoutingSummary({ mission_id: mission })).toMatchObject({
        quality_unavailable_reason: 'session_lineage_unavailable',
      });
      expect(projection).toHaveBeenCalledTimes(2);
      identity.mockReturnValue({ tier: 'public' });
      expect(() => runTaskModelRoutingSummary({ mission_id: mission })).toThrow(
        'outside the active scope'
      );
    } finally {
      identity.mockRestore();
      owner.mockRestore();
      projection.mockRestore();
    }
  });

  it('filters shared routing telemetry to the authoritative tenant scope', () => {
    const suffix = `report-ops-tenant-${process.pid}`;
    const taskEventsPath = pathResolver.sharedTmp(`${suffix}-tasks.jsonl`);
    const supervisorEventsPath = pathResolver.sharedTmp(`${suffix}-runtime.jsonl`);
    const previousTenant = process.env.KYBERION_TENANT;
    const previousScopeEnvPath = process.env.KYBERION_SCOPE_ENV_PATH;
    process.env.KYBERION_TENANT = 'tenant-a';
    process.env.KYBERION_SCOPE_ENV_PATH = pathResolver.sharedTmp(`${suffix}-scope.env`);
    resetCurrentScope();
    const issue = (tenant_slug?: string) => ({
      event_type: 'task_issued',
      mission_id: `MSN-${tenant_slug || 'legacy'}`,
      task_id: `task-${tenant_slug || 'legacy'}`,
      agent_id: `agent-${tenant_slug || 'legacy'}`,
      team_role: 'implementer',
      ...(tenant_slug ? { scope: { tenant_slug } } : {}),
      payload: {
        task_model_hint: {
          tier: 'small',
          effort: 'low',
          model_id: 'openai:gpt-5.4-mini',
        },
      },
    });
    const completion = (tenant_slug?: string) => ({
      decision: 'agent_runtime_ask_completed',
      agent_id: `agent-${tenant_slug || 'legacy'}`,
      model_id: 'openai:gpt-5.5',
      duration_ms: 100,
      input_tokens: 10,
      output_tokens: 5,
      ...(tenant_slug ? { scope: { tenant_slug } } : {}),
    });
    safeWriteFile(
      taskEventsPath,
      [issue('tenant-a'), issue('tenant-b'), issue()].map(JSON.stringify).join('\n') +
        '\nnot-json\n[]\n'
    );
    safeWriteFile(
      supervisorEventsPath,
      [completion('tenant-a'), completion('tenant-b'), completion()]
        .map(JSON.stringify)
        .join('\n') + '\n{"agent_id":7}\n'
    );
    try {
      const result = runTaskModelRoutingSummary({
        task_events_path: taskEventsPath,
        supervisor_events_path: supervisorEventsPath,
      });
      expect(result.samples).toHaveLength(1);
      expect(result.samples[0]?.mission_id).toBe('MSN-tenant-a');
      expect(() =>
        runTaskModelRoutingSummary({
          task_events_path: taskEventsPath,
          supervisor_events_path: supervisorEventsPath,
          output_path: pathResolver.sharedTmp('public/shared/' + suffix + '.json'),
        })
      ).toThrow('storage floor for the active tier and tenant');
      delete process.env.KYBERION_TENANT;
      expect(
        runTaskModelRoutingSummary({
          task_events_path: taskEventsPath,
          supervisor_events_path: supervisorEventsPath,
        }).samples.map((sample) => sample.mission_id)
      ).toEqual(['MSN-legacy']);
    } finally {
      resetCurrentScope();
      if (previousTenant === undefined) delete process.env.KYBERION_TENANT;
      else process.env.KYBERION_TENANT = previousTenant;
      if (previousScopeEnvPath === undefined) delete process.env.KYBERION_SCOPE_ENV_PATH;
      else process.env.KYBERION_SCOPE_ENV_PATH = previousScopeEnvPath;
      safeRmSync(taskEventsPath, { force: true });
      safeRmSync(supervisorEventsPath, { force: true });
      safeRmSync(pathResolver.sharedTmp(`${suffix}-scope.env`), { force: true });
    }
  });
});
