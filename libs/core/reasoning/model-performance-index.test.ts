import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mockFiles = vi.hoisted(() => new Map<string, string>());
const mockLstatIsFile = vi.hoisted(() => vi.fn(() => true));
const mockIndexWrites = vi.hoisted(() => ({ count: 0 }));

vi.mock('./reasoning-model-routing.js', () => ({
  loadModelRegistry: () => ({ models: [{ model_id: 'openai:test-model' }] }),
}));
vi.mock('../foundation/lock-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../foundation/lock-utils.js')>()),
  withLockSync: <T>(_key: string, run: () => T) => run(),
}));

vi.mock('../secure-io.js', () => ({
  assertSafeRepositoryPath: (filePath: string) => filePath,
  safeAppendFileSync: (filePath: string, data: string) =>
    mockFiles.set(filePath, `${mockFiles.get(filePath) || ''}${data}`),
  safeExistsSync: (filePath: string) => mockFiles.has(filePath),
  safeLstat: (p: string) => ({
    isFile: () => mockLstatIsFile(),
    size: mockFiles.get(p)?.length || 0,
    mtimeMs: 1,
    ino: 1,
  }),
  safeMkdir: () => {},
  safeReadFile: (filePath: string) => mockFiles.get(filePath) || '',
  loadJson: (filePath: string) => JSON.parse(mockFiles.get(filePath) || 'null'),
  safeWriteFile: (filePath: string, data: string) => {
    if (filePath.endsWith('/model-performance.json')) mockIndexWrites.count += 1;
    mockFiles.set(filePath, data);
  },
}));

describe('model performance index', () => {
  let mod: typeof import('./model-performance-index.js');

  beforeEach(async () => {
    mockFiles.clear();
    mockIndexWrites.count = 0;
    mockLstatIsFile.mockReturnValue(true);
    vi.resetModules();
    const { registerFoundationIo } = await import('../foundation/io.js');
    registerFoundationIo({
      loadJson: <T>(filePath: string): T => {
        if (
          filePath.includes('model-performance-index.schema.json') ||
          filePath.includes('model-role-outcome.schema.json') ||
          filePath.includes('model-role-feedback.schema.json')
        ) {
          return JSON.parse(
            fs.readFileSync(
              path.resolve('knowledge/product/schemas', path.basename(filePath)),
              'utf8'
            )
          ) as T;
        }
        return JSON.parse(mockFiles.get(filePath) || 'null') as T;
      },
      loadJsonIfPresent: <T>(filePath: string): T | null => {
        const value = mockFiles.get(filePath);
        return value === undefined ? null : (JSON.parse(value) as T);
      },
      appendFile: (filePath: string, content: string) =>
        mockFiles.set(filePath, `${mockFiles.get(filePath) || ''}${content}`),
      exists: (filePath: string) => mockFiles.has(filePath),
      readFile: (filePath: string) => mockFiles.get(filePath) || '',
      stat: (filePath: string) => {
        const value = mockFiles.get(filePath);
        if (value === undefined) throw new Error(`missing mock file: ${filePath}`);
        return { mtimeMs: 0, size: value.length };
      },
      writeFile: (filePath: string, content: string) => mockFiles.set(filePath, content),
    });
    mod = await import('./model-performance-index.js');
  });

  afterEach(() => {
    mockFiles.clear();
    mockIndexWrites.count = 0;
    mockLstatIsFile.mockReset();
  });

  it('learns a bounded model×role score from retrospective outcomes', () => {
    mod.recordModelRoleOutcomes(
      Array.from({ length: 5 }, (_, index) => ({
        mission_id: 'MSN-MODEL-001',
        task_id: `T-${index}`,
        team_role: 'implementer',
        provider: 'openai',
        model_id: 'openai:gpt-5.6-luna',
        final_status: index === 4 ? 'blocked' : 'done',
        recorded_at: new Date().toISOString(),
      }))
    );

    expect(mod.getModelRolePerformance('openai:gpt-5.6-luna', 'implementer')).toMatchObject({
      samples: 5,
      success: 4,
      blocked: 1,
    });
    expect(
      mod.modelPerformanceScoreAdjustment('openai:gpt-5.6-luna', 'implementer')
    ).toBeGreaterThan(0);
  });

  it('normalizes only known exact or unambiguous served model identities', () => {
    const models = ['a:unique', 'a:shared', 'b:shared', 'local:tag:v2'].map((model_id) => ({
      model_id,
    }));
    expect(mod.resolveObservedModelId('UNIQUE', models)).toBe('a:unique');
    expect(mod.resolveObservedModelId('a:shared', models)).toBe('a:shared');
    expect(mod.resolveObservedModelId('tag:v2', models)).toBe('local:tag:v2');
    expect(mod.resolveObservedModelId('shared', models)).toBeUndefined();
    expect(mod.resolveObservedModelId('unknown', models)).toBeUndefined();
  });

  it('learns from verified outcomes and ratings in exactly one scope and picks up subsequent appends', () => {
    const alpha = { tier: 'confidential', tenant_slug: 'alpha' } as const;
    const beta = { tier: 'confidential', tenant_slug: 'beta' } as const;
    const publicAlpha = { tier: 'public', tenant_slug: 'alpha' } as const;
    const modelId = 'openai:test-model';
    const row = {
      mission_id: 'M1',
      task_id: 'T1',
      team_role: 'worker',
      model_id: 'test-model',
      model_id_source: 'provider_reported' as const,
      final_status: 'done',
      recorded_at: '2026-01-01T00:00:00Z',
    };
    mod.recordModelRoleOutcomes(
      [
        row,
        { ...row, model_id: 'unregistered' },
        { ...row, task_id: 'ignored', model_id_source: undefined },
      ],
      alpha
    );
    mod.recordModelRoleOutcomes([row], alpha);
    expect(mod.getModelRolePerformance(modelId, 'worker', alpha)).toMatchObject({
      samples: 1,
      success: 1,
    });
    mod.recordModelRoleOutcomes([{ ...row, final_status: 'blocked' }], alpha);
    const rating = mod.recordModelRoleFeedback(
      { teamRole: 'worker', modelId: 'test-model', rating: 5, comment: 'in tenant' },
      alpha
    );
    expect(rating.model_id).toBe(modelId);
    expect(mod.getModelRolePerformance('test-model', 'worker', alpha)?.feedback_samples).toBe(1);
    mod.recordModelRoleOutcomes([{ ...row, recorded_at: '2025-12-31T23:59:00Z' }], alpha);
    expect(mod.getModelRolePerformance(modelId, 'worker', alpha)).toMatchObject({
      samples: 1,
      blocked: 1,
      average_rating: 5,
      feedback_samples: 1,
    });
    expect(mod.loadScopedModelPerformanceIndex(beta)).toEqual({});
    expect(mod.loadScopedModelPerformanceIndex(publicAlpha)).toEqual({});
    expect(mod.loadModelPerformanceIndex()).toEqual({});
    expect(mockFiles.has(mod.modelRoleFeedbackPath())).toBe(false);
    expect(mockFiles.has(mod.modelRoleOutcomesPath())).toBe(false);

    const journal = mod.modelRoleFeedbackPath(alpha);
    expect(mod.loadScopedModelPerformanceIndex(alpha)).toHaveProperty('openai:test-model|worker');
    mockFiles.set(
      journal,
      mockFiles.get(journal)! +
        JSON.stringify(rating) +
        '\n' +
        JSON.stringify({ ...rating, feedback_id: 'second', rating: 1 }) +
        '\n'
    );
    expect(mod.getModelRolePerformance(modelId, 'worker', alpha)).toMatchObject({
      average_rating: 3,
      feedback_samples: 2,
    });
  });

  it('keeps the latest observation when an old retry arrives after a repeated status', () => {
    const scope = { tier: 'public' } as const;
    const row = {
      mission_id: 'MSN-REPLAY',
      task_id: 'T-1',
      team_role: 'worker',
      model_id: 'test-model',
      model_id_source: 'provider_reported' as const,
      final_status: 'done',
      recorded_at: '2026-11-01T12:00:00Z',
    };
    mod.recordModelRoleOutcomes([row], scope);
    mod.recordModelRoleOutcomes([{ ...row, recorded_at: '2026-11-01T12:02:00Z' }], scope);
    mod.recordModelRoleOutcomes(
      [{ ...row, final_status: 'blocked', recorded_at: '2026-11-01T12:01:00Z' }],
      scope
    );
    expect(mod.getModelRolePerformance(row.model_id, row.team_role, scope)).toMatchObject({
      samples: 1,
      success: 1,
    });
  });

  it('rechecks the active tenant even after authorized access to a public partition', () => {
    const alpha = { tier: 'public', tenant_slug: 'alpha' } as const;
    vi.stubEnv('KYBERION_TENANT', 'alpha');
    try {
      mod.recordModelRoleFeedback({ teamRole: 'worker', modelId: 'test-model', rating: 5 }, alpha);
      expect(mod.getModelRolePerformance('test-model', 'worker', alpha)?.feedback_samples).toBe(1);
      vi.stubEnv('KYBERION_TENANT', 'beta');
      expect(() => mod.loadScopedModelPerformanceIndex(alpha)).toThrow('active tenant scope');
      expect(mod.getModelRolePerformance('test-model', 'worker', alpha)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps personal owner and mission evidence separate, including when tier and tenant match', () => {
    const one = { tier: 'personal', mission_id: 'MSN-ONE' } as const;
    const two = { tier: 'personal', mission_id: 'MSN-TWO' } as const;
    const alice = { tier: 'personal', nhi_id: 'alice' } as const;
    const bob = { tier: 'personal', nhi_id: 'bob' } as const;
    mod.recordModelRoleFeedback({ teamRole: 'worker', modelId: 'test-model', rating: 5 }, one);
    mod.recordModelRoleFeedback({ teamRole: 'worker', modelId: 'test-model', rating: 4 }, alice);
    expect(mod.loadScopedModelPerformanceIndex(two)).toEqual({});
    expect(mod.loadScopedModelPerformanceIndex({ ...two, nhi_id: 'alice' })).toEqual({});
    expect(() =>
      mod.recordModelRoleFeedback(
        { teamRole: 'worker', modelId: 'test-model', rating: 5, missionId: two.mission_id },
        one
      )
    ).toThrow('does not match');
    expect(mod.loadScopedModelPerformanceIndex(bob)).toEqual({});
    expect(
      mod.loadScopedModelPerformanceIndex(alice)['openai:test-model|worker'].average_rating
    ).toBe(4);
    expect(() => mod.loadScopedModelPerformanceIndex({ tier: 'personal' })).toThrow(
      'owner or mission'
    );
    expect(() => mod.loadScopedModelPerformanceIndex({ tier: 'confidential' })).toThrow(
      'requires a tenant'
    );
    expect(() =>
      mod.modelRoleFeedbackPath({ tier: 'confidential', tenant_slug: '../escape' })
    ).toThrow();
  });

  it('accepts explicit user feedback and keeps one sample from changing routing', () => {
    mod.recordModelRoleFeedback({
      modelId: 'anthropic:claude-sonnet-5',
      teamRole: 'planner',
      rating: 5,
      source: 'user',
      comment: 'clear plan',
    });

    expect(mod.getModelRolePerformance('anthropic:claude-sonnet-5', 'planner')).toMatchObject({
      feedback_samples: 1,
      average_rating: 5,
    });
    expect(mod.modelPerformanceScoreAdjustment('anthropic:claude-sonnet-5', 'planner')).toBe(0);
  });

  it('does not inflate objective samples when the same retrospective is replayed', () => {
    const outcome = {
      mission_id: 'MSN-REPLAY-001',
      task_id: 'T-1',
      team_role: 'reviewer',
      model_id: 'openai:gpt-5.6-luna',
      final_status: 'done',
      recorded_at: new Date().toISOString(),
    };

    mod.recordModelRoleOutcomes([outcome]);
    const writesAfterFirstRecord = mockIndexWrites.count;
    mod.recordModelRoleOutcomes([outcome]);

    expect(mod.getModelRolePerformance(outcome.model_id, outcome.team_role)).toMatchObject({
      samples: 1,
      success: 1,
    });
    expect(writesAfterFirstRecord).toBe(1);
    expect(mockIndexWrites.count).toBe(writesAfterFirstRecord);
  });

  it('rebuilds the projection for a replay when the index is missing', () => {
    const outcome = {
      mission_id: 'MSN-REPLAY-INDEX-001',
      task_id: 'T-1',
      team_role: 'reviewer',
      model_id: 'openai:gpt-5.6-luna',
      final_status: 'done',
      recorded_at: new Date().toISOString(),
    };

    mod.recordModelRoleOutcomes([outcome]);
    expect(mockIndexWrites.count).toBe(1);
    mockFiles.delete(mod.modelPerformanceIndexPath());

    mod.recordModelRoleOutcomes([outcome]);

    expect(mockIndexWrites.count).toBe(2);
    expect(mockFiles.has(mod.modelPerformanceIndexPath())).toBe(true);
  });

  it('rejects oversized feedback fields before writing', () => {
    expect(() =>
      mod.recordModelRoleFeedback({
        modelId: 'x'.repeat(161),
        teamRole: 'planner',
        rating: 5,
      })
    ).toThrow('modelId is too long');
  });

  it('rejects malformed persisted projections before routing uses them', () => {
    expect(() =>
      mod.parseModelPerformanceIndex({
        by_model_role: {
          'openai:gpt-5.6-luna|planner': {
            samples: 5,
            success: 5,
            review: 0,
            blocked: 0,
            success_rate: 1,
            feedback_samples: 0,
            average_rating: 0,
            unexpected: true,
          },
        },
      })
    ).toThrow('contains unknown field(s)');
    expect(() =>
      mod.parseModelPerformanceIndex(
        JSON.parse(
          '{"by_model_role":{"__proto__":{"samples":0,"success":0,"review":0,"blocked":0,"success_rate":0,"feedback_samples":0,"average_rating":0}}}'
        )
      )
    ).toThrow('dangerous JSON key');
  });

  it('loads persisted projections through the governed catalog and rejects directories', () => {
    const indexPath = mod.modelPerformanceIndexPath();
    const projection = {
      by_model_role: {
        'openai:gpt-5.6-luna|planner': {
          samples: 5,
          success: 5,
          review: 0,
          blocked: 0,
          success_rate: 1,
          feedback_samples: 0,
          average_rating: 0,
        },
      },
    };
    mockFiles.set(indexPath, JSON.stringify(projection));
    expect(mod.loadModelPerformanceIndexAtPath(indexPath)).toEqual(projection);

    mockLstatIsFile.mockReturnValue(false);
    expect(() => mod.loadModelPerformanceIndexAtPath(indexPath)).toThrow('regular file');
  });

  it('skips schema-invalid outcome and feedback rows during rebuild', () => {
    const outcomesPath = mod.modelRoleOutcomesPath();
    const feedbackPath = mod.modelRoleFeedbackPath();
    mockFiles.set(
      outcomesPath,
      `${JSON.stringify({
        mission_id: 'MSN-BROKEN',
        task_id: 'T-1',
        team_role: 'planner',
        model_id: 'openai:gpt-5.6-luna',
        final_status: 'done',
        recorded_at: 'not-a-date',
      })}\n`
    );
    mockFiles.set(
      feedbackPath,
      `${JSON.stringify({
        feedback_id: 'MFB-BROKEN',
        model_id: 'openai:gpt-5.6-luna',
        team_role: 'planner',
        rating: 9,
        source: 'user',
        recorded_at: '2026-09-03T00:00:00.000Z',
      })}\n`
    );

    expect(mod.rebuildModelPerformanceIndex()).toEqual({});
  });

  it('rejects outcome and feedback directories before rebuilding', () => {
    mockFiles.set(mod.modelRoleOutcomesPath(), 'directory');
    mockLstatIsFile.mockReturnValue(false);

    expect(() => mod.rebuildModelPerformanceIndex()).toThrow('record log must be a regular file');
  });
});
