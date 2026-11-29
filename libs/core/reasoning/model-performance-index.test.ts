import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const mockFiles = vi.hoisted(() => new Map<string, string>());
const mockLstatIsFile = vi.hoisted(() => vi.fn(() => true));
const mockIndexWrites = vi.hoisted(() => ({ count: 0 }));
const journalOpens = vi.fn();
const journalReads = vi.fn();
const journalCloses = vi.fn();
const deniedFiles = new Set<string>();
const versions = new Map<string, number>();

vi.mock('./reasoning-model-routing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./reasoning-model-routing.js')>();
  const fixture = [{ model_id: 'openai:test-model' }];
  return {
    ...actual,
    loadModelRegistry: () => ({ models: fixture }),
    resolveRegisteredModelId: (id: string, models: readonly { model_id: string }[] = fixture) =>
      actual.resolveRegisteredModelId(id, models),
  };
});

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
    deniedFiles.clear();
    versions.clear();
    journalOpens.mockClear();
    journalReads.mockClear();
    journalCloses.mockClear();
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
          const override = mockFiles.get(filePath);
          if (override) return JSON.parse(override) as T;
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
      readRange: (file, position, length) =>
        Buffer.from(mockFiles.get(file) || '').subarray(position, position + length),
      openRangeReader: (file) => {
        journalOpens(file);
        if (deniedFiles.has(file)) throw new Error('content read denied');
        const raw = mockFiles.get(file);
        if (raw === undefined) throw Object.assign(new Error('missing file'), { code: 'ENOENT' });
        if (!mockLstatIsFile()) throw new Error('record log must be a regular file');
        const contents = Buffer.from(raw);
        return {
          size: contents.byteLength,
          dev: 1,
          ino: 1,
          version: String(versions.get(file) || 0) + ':' + contents.byteLength,
          read(position, length) {
            journalReads(file);
            return contents.subarray(position, position + length);
          },
          close() {
            journalCloses(file);
          },
        };
      },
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

  it('filters both journals by persisted mission and task even after a partition cache hit', () => {
    const scope = { tier: 'public', tenant_slug: 'alpha' } as const;
    const base = {
      model_id: 'test-model',
      model_id_source: 'provider_reported' as const,
      team_role: 'reviewer',
      recorded_at: '2026-01-01T00:00:00Z',
    };
    mod.recordModelRoleOutcomes(
      [
        { ...base, mission_id: 'M1', task_id: 'T1', final_status: 'done' },
        { ...base, mission_id: 'M1', task_id: 'T2', final_status: 'review' },
        { ...base, mission_id: 'M2', task_id: 'T1', final_status: 'blocked' },
      ],
      scope
    );
    const rating = { modelId: 'test-model', teamRole: 'reviewer' };
    mod.recordModelRoleFeedback({ ...rating, rating: 5, missionId: 'M1', taskId: 'T1' }, scope);
    mod.recordModelRoleFeedback({ ...rating, rating: 3, missionId: 'm1' }, scope);
    mod.recordModelRoleFeedback({ ...rating, rating: 1, missionId: 'M2', taskId: 'T1' }, scope);
    mod.recordModelRoleFeedback({ ...rating, rating: 2 }, scope);
    const key = 'openai:test-model|reviewer';
    expect(mod.loadScopedModelPerformanceIndex(scope)[key]).toMatchObject({
      samples: 3,
      feedback_samples: 4,
    });
    const mission = { mission_id: 'M1' };
    expect(mod.loadScopedModelPerformanceIndex(scope, mission)[key]).toMatchObject({
      samples: 2,
      success: 1,
      review: 1,
      feedback_samples: 2,
      average_rating: 4,
    });
    expect(
      mod.loadScopedModelPerformanceIndex(scope, { ...mission, task_id: 'T1' })[key]
    ).toMatchObject({
      samples: 1,
      success: 1,
      feedback_samples: 1,
      average_rating: 5,
    });
    expect(mod.loadScopedModelPerformanceIndex(scope, { ...mission, task_id: 'unknown' })).toEqual(
      {}
    );
    expect(() =>
      mod.loadScopedModelPerformanceIndex({ ...scope, mission_id: 'M2' }, mission)
    ).toThrow('matching mission');
    expect(() => mod.loadScopedModelPerformanceIndex(scope, { ...mission, task_id: '' })).toThrow(
      'valid task'
    );
    expect(mod.loadScopedModelPerformanceIndex(scope)[key]).toMatchObject({
      samples: 3,
      feedback_samples: 4,
    });
  });

  it('reauthorizes both files and isolates cached values, then detects replacement, removal and scope changes', () => {
    const scope = { tier: 'public', tenant_slug: 'alpha' } as const;
    const role = 'openai:test-model|worker';
    const row = mod.recordModelRoleFeedback(
      { modelId: 'test-model', teamRole: 'worker', rating: 5 },
      scope
    );
    const file = mod.modelRoleFeedbackPath(scope);
    const other = mod.modelRoleOutcomesPath(scope);
    mockFiles.set(other, '');
    const first = mod.loadScopedModelPerformanceIndex(scope);
    first[role].average_rating = 0;
    journalReads.mockClear();
    journalOpens.mockClear();
    expect(mod.loadScopedModelPerformanceIndex(scope)[role].average_rating).toBe(5);
    expect(journalReads).not.toHaveBeenCalled();
    expect(journalOpens.mock.calls.map(([path]) => path)).toEqual([other, file]);
    deniedFiles.add(file);
    journalCloses.mockClear();
    expect(() => mod.loadScopedModelPerformanceIndex(scope)).toThrow('content read denied');
    expect(journalCloses).toHaveBeenCalledWith(other);
    deniedFiles.clear();
    mockFiles.set(file, JSON.stringify({ ...row, rating: 2 }) + '\n');
    versions.set(file, 2);
    expect(mod.loadScopedModelPerformanceIndex(scope)[role].average_rating).toBe(2);
    expect(mod.loadScopedModelPerformanceIndex({ tier: 'public', tenant_slug: 'beta' })).toEqual(
      {}
    );
    journalReads.mockClear();
    expect(mod.loadScopedModelPerformanceIndex(scope)[role].average_rating).toBe(2);
    expect(journalReads).toHaveBeenCalledWith(file);
    mockFiles.delete(file);
    expect(mod.loadScopedModelPerformanceIndex(scope)).toEqual({});
  });

  it('invalidates an unchanged journal when the governing row schema changes', async () => {
    const scope = { tier: 'public' } as const;
    mod.recordModelRoleFeedback({ teamRole: 'worker', modelId: 'test-model', rating: 5 }, scope);
    expect(
      mod.loadScopedModelPerformanceIndex(scope)['openai:test-model|worker']?.feedback_samples
    ).toBe(1);
    const { pathResolver } = await import('../path-resolver.js');
    const schemaPath = pathResolver.knowledge('product/schemas/model-role-feedback.schema.json');
    const schema = JSON.parse(
      fs.readFileSync(
        path.resolve('knowledge/product/schemas/model-role-feedback.schema.json'),
        'utf8'
      )
    );
    schema.properties.rating.maximum = 4;
    mockFiles.set(schemaPath, JSON.stringify(schema));
    expect(mod.loadScopedModelPerformanceIndex(scope)).toEqual({});
    expect(() => mod.loadScopedModelPerformanceIndex(undefined as unknown as typeof scope)).toThrow(
      'scope is required'
    );
  });

  it('separates a torn JSONL tail from a valid rating and a valid outcome on recovery', () => {
    const scope = { tier: 'public' } as const;
    mockFiles.set(mod.modelRoleFeedbackPath(scope), '{"feedback_id":');
    mockFiles.set(mod.modelRoleOutcomesPath(scope), '{"model_id":');
    mod.recordModelRoleFeedback({ teamRole: 'worker', modelId: 'test-model', rating: 3 }, scope);
    mod.recordModelRoleOutcomes(
      [
        {
          mission_id: 'MSN-RECOVER',
          task_id: 'T-1',
          team_role: 'worker',
          model_id: 'test-model',
          model_id_source: 'provider_reported',
          final_status: 'done',
          recorded_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      scope
    );
    expect(mod.loadScopedModelPerformanceIndex(scope)['openai:test-model|worker']).toMatchObject({
      samples: 1,
      success: 1,
      feedback_samples: 1,
      average_rating: 3,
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
