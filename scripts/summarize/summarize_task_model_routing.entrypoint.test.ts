import { afterEach, describe, expect, it, vi } from 'vitest';
import * as reportOps from '@agent/core/report-ops';
import { pathResolver } from '@agent/core/path-resolver';
import { safeReadFile } from '@agent/core/secure-io';
import { OwnerScopeError } from '@agent/core/owner-scope';
import { main } from './summarize_task_model_routing.js';

describe('task model routing summary entrypoint', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects unknown or empty scope flags before reading any report', () => {
    const reader = vi.spyOn(reportOps, 'runTaskModelRoutingSummary');
    expect(() => main(['--mission-idd', 'MSN-FIXTURE'])).toThrow('Unknown option');
    expect(() => main(['--mission-id='])).toThrow('requires a value');
    expect(() => main(['--mission-id', '--json'])).toThrow();
    expect(reader).not.toHaveBeenCalled();
  });

  it('shows metric coverage, provider identity gaps and progress toward role comparison', () => {
    const scope = { tier: 'public', mission_id: 'MSN-FIXTURE' } as const;
    const base = {
      mission_id: scope.mission_id,
      task_id: 'task',
      team_role: 'reviewer',
      agent_id: 'a',
      task_model_hint: { tier: 'large', effort: 'high', model_id: 'test:plan' },
      scope,
    };
    const samples = reportOps.buildTaskRoutingSamples(
      [],
      [
        {
          ...base,
          routing_attempt_id: 'run1',
          decision: 'task_model_routing_completed',
          model_identity_source: 'provider_reported',
          model_id: 'test:served',
          input_tokens: 0,
        },
        {
          ...base,
          routing_attempt_id: 'run2',
          decision: 'task_model_routing_failed',
          duration_ms: 150,
        },
      ],
      scope
    );
    const result = {
      scope,
      samples,
      rows: reportOps.summarizeTaskRouting(samples),
      quality: {
        ...scope,
        history_scope: 'partition' as const,
        minimum_samples: 5,
        by_model_role: {
          'test:served|reviewer': {
            samples: 1,
            success: 1,
            review: 0,
            blocked: 0,
            success_rate: 1,
            feedback_samples: 2,
            average_rating: 4,
            quality_score: 0.94,
            enough_evidence: false,
          },
        },
      },
    };
    vi.spyOn(reportOps, 'runTaskModelRoutingSummary').mockReturnValue(result);
    const text = main(['--mission-id', scope.mission_id]).output;
    for (const expected of [
      'Scope public/shared',
      'all history in public/shared',
      '1 completed, 1 failed',
      'test:plan',
      'test:served',
      'identified on 1/2',
      'input 0 (n=1)',
      'output unknown (n=0)',
      '2 more needed for comparison',
      '4.00/5',
    ])
      expect(text).toContain(expected);
    expect(main(['--mission-id', scope.mission_id, '--json']).output).toEqual(result);
  });

  it('identifies task-limited and session-unavailable quality without inviting a broader read', () => {
    const scope = { tier: 'public', mission_id: 'MSN-SCOPE', task_id: 'task-a' } as const;
    const reader = vi.spyOn(reportOps, 'runTaskModelRoutingSummary').mockReturnValue({
      scope,
      rows: [],
      samples: [],
      quality: { ...scope, history_scope: 'task', minimum_samples: 5, by_model_role: {} },
    });
    expect(main(['--mission-id', scope.mission_id]).output).toContain(
      'Role quality — mission MSN-SCOPE · task task-a'
    );
    reader.mockReturnValue({
      scope: { ...scope, session_id: 'session' },
      rows: [],
      samples: [],
      quality_unavailable_reason: 'session_lineage_unavailable',
    });
    const text = main(['--mission-id', scope.mission_id]).output;
    expect(text).toContain('unavailable for this session');
    expect(text).not.toContain('run pnpm kyberion reasoning stats');
    expect(main(['--mission-id', scope.mission_id, '--json']).output).toMatchObject({
      quality_unavailable_reason: 'session_lineage_unavailable',
    });
  });

  it('preserves the owner resolver error code and remedy on a missing mission', () => {
    const err = new OwnerScopeError({
      code: 'OWNER_NOT_FOUND',
      owner: { kind: 'mission', id: 'MSN-MISSING' },
      what: 'not found',
      why: 'no visible record',
      remedy: 'check the mission id',
    });
    vi.spyOn(reportOps, 'runTaskModelRoutingSummary').mockImplementation(() => {
      throw err;
    });
    expect(() => main(['--mission-id', 'MSN-MISSING'])).toThrow(
      expect.objectContaining({
        details: {
          code: 'OWNER_NOT_FOUND',
          category: 'not_found',
          retryable: false,
          next_action: 'check the mission id',
        },
      })
    );
  });

  it('guides an empty view and emits parseable JSON when saved to disk', () => {
    const report = { scope: { tier: 'public' } as const, samples: [], rows: [] };
    const reader = vi.spyOn(reportOps, 'runTaskModelRoutingSummary').mockReturnValue(report);
    expect(main([]).output).toContain('No routed task attempts');
    reader.mockReturnValue({ ...report, output_path: '/example/report.json' });
    expect(main(['--output', 'report.json', '--json']).output).toEqual({
      scope: report.scope,
      output_path: '/example/report.json',
    });
  });
  it('returns a not_found diagnostic when an explicit stream is missing', () => {
    vi.spyOn(reportOps, 'runTaskModelRoutingSummary').mockImplementation(() => {
      throw new Error('[REPORT_OPS_RESOURCE] requested event stream was not found');
    });
    expect(() => main(['--task-events', 'missing'])).toThrow(
      expect.objectContaining({
        details: expect.objectContaining({ code: 'EVENT_STREAM_NOT_FOUND', category: 'not_found' }),
      })
    );
  });

  it('keeps report output behind the shared harness', () => {
    const source = String(
      safeReadFile(pathResolver.rootResolve('scripts/summarize/summarize_task_model_routing.ts'), {
        encoding: 'utf8',
      })
    );

    expect(source).toContain('print(result.output)');
    expect(source).not.toContain('console.log(');
  });

  it('handles help without loading task or supervisor events', () => {
    expect(main(['--help'])).toEqual({
      help: expect.stringContaining('kyberion reasoning stats'),
    });
  });
});
