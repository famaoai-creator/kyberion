import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  loadOperation: vi.fn(),
  listOperations: vi.fn(),
  loadState: vi.fn(),
  listRuns: vi.fn(),
  saveRun: vi.fn(),
  saveState: vi.fn(),
  loadIncident: vi.fn(),
  saveIncident: vi.fn(),
  pipeline: vi.fn(),
  readFile: vi.fn(),
  listIncidents: vi.fn(),
}));
vi.mock('@agent/core/organization/organization-operating-model-operations', () => ({
  loadOrganizationOperation: mocks.loadOperation,
  listOrganizationOperations: mocks.listOperations,
  loadOrganizationOperationState: mocks.loadState,
  listOrganizationOperationRuns: mocks.listRuns,
  saveOrganizationOperationRun: mocks.saveRun,
  saveOrganizationOperationState: mocks.saveState,
  loadOrganizationIncident: mocks.loadIncident,
  saveOrganizationIncident: mocks.saveIncident,
}));
vi.mock('@agent/core/path-resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/path-resolver')>();
  const overrides: Record<string, unknown> = {
    rootDir: () => '/repo',
    knowledge: (relative = '') => `/repo/knowledge/${relative}`,
  };
  return {
    ...actual,
    pathResolver: new Proxy(actual.pathResolver, {
      get: (target, key, receiver) =>
        typeof key === 'string' && key in overrides
          ? overrides[key]
          : Reflect.get(target, key, receiver),
    }),
  };
});
vi.mock('@agent/core/organization/organization-interventions', () => ({
  createOrganizationIncident: (input: Record<string, unknown>) => ({
    incident_id: input.incidentId,
    operation_id: input.operationId,
    severity: input.severity,
  }),
}));
vi.mock('@agent/core/secure-io', () => ({ safeExistsSync: () => true }));
vi.mock('@agent/core/foundation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/foundation')>()),
  readJson: mocks.readFile,
}));
vi.mock('@agent/core/organization/organization-operating-model-management', () => ({
  listOrganizationIncidents: mocks.listIncidents,
}));
vi.mock('@agent/core/foundation/lock-utils', () => ({
  withLock: (_id: string, fn: () => Promise<unknown>) => fn(),
}));
vi.mock('@agent/core/scope-context', () => ({
  resolveScopeResolution: () => ({ scope: { tier: 'public' } }),
}));
vi.mock('../lib/pipeline-file-runner.js', () => ({ pipelineFileRunner: () => mocks.pipeline }));

import { currentExecutionScope } from '@agent/core/foundation';
import {
  executeOrganizationOperation,
  executeScheduledOrganizationOperation,
  tickOrganizationOperations,
} from './organization_operation_execute.js';

const args = [
  '--organization-id',
  'ORG-1',
  '--tier',
  'public',
  '--operation-id',
  'OP-1',
  '--run-id',
  'RUN-1',
];
const operation = {
  operation_id: 'OP-1',
  organization_id: 'ORG-1',
  tier: 'public',
  status: 'active',
  owner_role: 'operator',
  updated_at: '2026-09-01T00:00:00.000Z',
  trigger: { kind: 'manual' },
  execution_target: { kind: 'pipeline', ref: 'pipelines/example.json' },
  automation_boundary: { approval_required_actions: [], forbidden_actions: [] },
};

describe('organization operation execution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadOperation.mockReturnValue(operation);
    mocks.listRuns.mockReturnValue([]);
    mocks.loadIncident.mockReturnValue(null);
    mocks.readFile.mockReturnValue({ steps: [{ op: 'system:log' }] });
    mocks.listIncidents.mockReturnValue([]);
  });

  const baselineOutcome = {
    steps: [{ op: 'system:baseline_check' }],
    outcome: {
      from: 'baseline_check.status',
      attention: ['needs_attention'],
      failed: ['needs_recovery'],
      summary_from: 'baseline_check.next_step',
    },
  };
  const completedWith = (status: string) => ({
    trace: { traceId: 'T-OUT' },
    results: [{ status: 'success' }],
    context: { baseline_check: { status, next_step: 'inspect schedules' } },
  });

  it('records an attention outcome on a completed run and opens one incident', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.readFile.mockReturnValue(baselineOutcome);
    mocks.pipeline.mockResolvedValue(completedWith('needs_attention'));
    try {
      await executeOrganizationOperation([...args, '--apply']);
      expect(mocks.saveRun).toHaveBeenLastCalledWith(
        expect.objectContaining({
          status: 'succeeded',
          result_summary: 'baseline_check.status=needs_attention: inspect schedules',
          metadata: { outcome: 'attention', outcome_value: 'needs_attention' },
        })
      );
      expect(mocks.saveIncident).toHaveBeenCalledTimes(1);
      expect(mocks.saveIncident).toHaveBeenCalledWith(
        expect.objectContaining({ operation_id: 'OP-1', severity: 'medium' })
      );
    } finally {
      output.mockRestore();
    }
  });

  it('does not open a second incident while one is open for the operation', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.readFile.mockReturnValue(baselineOutcome);
    mocks.pipeline.mockResolvedValue(completedWith('needs_attention'));
    mocks.listIncidents.mockReturnValue([{ operation_id: 'OP-1', status: 'triaging' }]);
    try {
      await executeOrganizationOperation([...args, '--apply']);
      expect(mocks.saveIncident).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
    }
  });

  it('keeps a recorded attention run when the incident store cannot be read', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.readFile.mockReturnValue(baselineOutcome);
    mocks.pipeline.mockResolvedValue(completedWith('needs_attention'));
    mocks.listIncidents.mockImplementation(() => {
      throw new Error('incident store unreadable');
    });
    try {
      await executeOrganizationOperation([...args, '--apply']);
      expect(mocks.saveRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'succeeded', metadata: expect.anything() })
      );
      expect(mocks.saveIncident).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
    }
  });

  it('treats an unreadable pipeline definition as no outcome declaration', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.readFile.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    mocks.pipeline.mockResolvedValue(completedWith('needs_attention'));
    try {
      await executeOrganizationOperation([...args, '--apply']);
      expect(mocks.saveRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'succeeded', result_summary: 'Pipeline completed.' })
      );
    } finally {
      output.mockRestore();
    }
  });

  it('fails the run when the declared outcome is a failed value', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.readFile.mockReturnValue(baselineOutcome);
    mocks.pipeline.mockResolvedValue(completedWith('needs_recovery'));
    try {
      await expect(executeOrganizationOperation([...args, '--apply'])).rejects.toThrow(
        /baseline_check.status=needs_recovery/
      );
      expect(mocks.saveRun).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'failed' }));
    } finally {
      output.mockRestore();
    }
  });

  it('keeps step-status-only behaviour for a pipeline without an outcome block', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.pipeline.mockResolvedValue(completedWith('needs_attention'));
    try {
      await executeOrganizationOperation([...args, '--apply']);
      expect(mocks.saveRun).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'succeeded', result_summary: 'Pipeline completed.' })
      );
      expect(mocks.saveIncident).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
    }
  });

  it('keeps dry-run free of execution and writes', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      await executeOrganizationOperation([...args, '--dry-run']);
      expect(mocks.pipeline).not.toHaveBeenCalled();
      expect(mocks.saveRun).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
    }
  });

  it('records a failed pipeline run and opens an incident', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.pipeline.mockRejectedValue(new Error('pipeline failed'));
    try {
      await expect(executeOrganizationOperation([...args, '--apply'])).rejects.toThrow(
        /Operation run failed/
      );
      expect(mocks.pipeline).toHaveBeenCalledWith(
        'pipelines/example.json',
        expect.objectContaining({
          payloadScope: expect.objectContaining({ tier: 'public' }),
        })
      );
      expect(mocks.saveRun).toHaveBeenCalledWith(expect.objectContaining({ status: 'started' }));
      expect(mocks.saveRun).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
      expect(mocks.saveIncident).toHaveBeenCalledWith(
        expect.objectContaining({
          incident_id: expect.stringMatching(/^operation-/),
          operation_id: 'OP-1',
        })
      );
    } finally {
      output.mockRestore();
    }
  });

  it('reports due scheduled work without starting it on dry-run', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.listOperations.mockReturnValue([
      { ...operation, trigger: { kind: 'schedule', expression: '* * * * *', timezone: 'UTC' } },
    ]);
    mocks.loadState.mockReturnValue(null);
    try {
      await tickOrganizationOperations([
        '--organization-id',
        'ORG-1',
        '--tier',
        'public',
        '--dry-run',
      ]);
      expect(output).toHaveBeenCalledWith(expect.stringContaining('scheduled-'));
      expect(mocks.pipeline).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
    }
  });

  it('marks an interrupted started run blocked and raises an incident on tick', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    mocks.listRuns.mockReturnValue([
      {
        run_id: 'RUN-1',
        operation_id: 'OP-1',
        status: 'started',
        organization_id: 'ORG-1',
        tier: 'public',
        started_at: '2026-09-01T00:00:00.000Z',
        recorded_at: '2026-09-01T00:00:00.000Z',
      },
    ]);
    mocks.listOperations.mockReturnValue([]);
    mocks.loadState.mockReturnValue({ status: 'running', due_status: 'not_scheduled' });
    try {
      await tickOrganizationOperations([
        '--organization-id',
        'ORG-1',
        '--tier',
        'public',
        '--apply',
      ]);
      expect(mocks.saveRun).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'blocked', run_id: 'RUN-1' })
      );
      expect(mocks.saveIncident).toHaveBeenCalledWith(
        expect.objectContaining({ operation_id: 'OP-1' })
      );
      expect(mocks.pipeline).not.toHaveBeenCalled();
    } finally {
      output.mockRestore();
    }
  });

  it('runs a scheduled pipeline inside the operation tenant and organization scope', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const scopes: unknown[] = [];
    mocks.loadOperation.mockReturnValue({
      ...operation,
      tier: 'confidential',
      tenant_slug: 'acme',
    });
    mocks.pipeline.mockImplementation(async () => {
      scopes.push(currentExecutionScope());
      return { trace: { traceId: 'T-1' }, results: [] };
    });
    try {
      await executeScheduledOrganizationOperation({
        organizationId: 'ORG-1',
        operationId: 'OP-1',
        runId: 'scheduled-1',
        tier: 'confidential',
        tenantSlug: 'acme',
      });
      expect(scopes).toEqual([
        expect.objectContaining({
          tenantBound: true,
          tenantSlug: 'acme',
          organizationId: 'ORG-1',
          assumedRole: 'organization_operator',
        }),
      ]);
      expect(currentExecutionScope()).toBeUndefined();
      expect(mocks.saveRun).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'succeeded', tenant_slug: 'acme' })
      );
    } finally {
      output.mockRestore();
    }
  });

  it('never binds or persists the shared partition as a tenant for a scheduled run', async () => {
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const scopes: Array<ReturnType<typeof currentExecutionScope>> = [];
    mocks.pipeline.mockImplementation(async () => {
      scopes.push(currentExecutionScope());
      return { trace: { traceId: 'T-2' }, results: [] };
    });
    try {
      await executeScheduledOrganizationOperation({
        organizationId: 'ORG-1',
        operationId: 'OP-1',
        runId: 'scheduled-2',
        tier: 'public',
        tenantSlug: 'shared',
      });
      expect(scopes[0]).toMatchObject({ organizationId: 'ORG-1', tenantBound: false });
      expect(scopes[0]?.tenantSlug).toBeUndefined();
      for (const [record] of [...mocks.saveRun.mock.calls, ...mocks.saveState.mock.calls]) {
        expect(record).not.toHaveProperty('tenant_slug');
      }
      expect(mocks.pipeline).toHaveBeenCalledWith(
        'pipelines/example.json',
        expect.objectContaining({
          context: expect.objectContaining({ tenant_slug: undefined }),
        })
      );
    } finally {
      output.mockRestore();
    }
  });
});
