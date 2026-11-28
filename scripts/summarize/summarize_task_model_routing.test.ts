import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pathResolver, safeReadFile, safeRmSync } from '@agent/core';
import {
  buildTaskRoutingSamples,
  summarizeTaskRouting,
  writeTaskRoutingSummary,
} from './summarize_task_model_routing.js';
describe('summarize_task_model_routing', () => {
  it('correlates task issues with runtime completions and aggregates by role and tier', () => {
    const samples = buildTaskRoutingSamples(
      [
        {
          event_type: 'task_issued',
          mission_id: 'MSN-1',
          task_id: 'task-1',
          agent_id: 'agent-1',
          team_role: 'implementer',
          correlation_id: 'first',
          payload: {
            task_model_hint: {
              tier: 'small',
              effort: 'low',
              model_id: 'openai:gpt-5.4-mini',
              route_reason: 'mechanical',
            },
          },
        },
        {
          event_type: 'task_issued',
          mission_id: 'MSN-1',
          task_id: 'task-1',
          agent_id: 'agent-1',
          team_role: 'implementer',
          correlation_id: 'second',
          payload: {
            task_model_hint: {
              tier: 'small',
              effort: 'low',
              model_id: 'openai:gpt-5.4-mini',
              route_reason: 'mechanical',
            },
          },
        },
      ],
      [
        {
          correlation_id: 'first',
          model_identity_source: 'provider_reported',
          decision: 'agent_runtime_ask_completed',
          agent_id: 'agent-1',
          model_id: 'openai:gpt-5.5',
          duration_ms: 1200,
          input_tokens: 100,
          output_tokens: 50,
          total_tokens: 150,
        },
        {
          correlation_id: 'second',
          model_identity_source: 'provider_reported',
          decision: 'agent_runtime_ask_completed',
          agent_id: 'agent-1',
          model_id: 'openai:gpt-5.5',
          duration_ms: 1400,
          input_tokens: 120,
          output_tokens: 70,
          total_tokens: 190,
        },
      ]
    );

    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({
      planned_tier: 'small',
      actual_model_id: 'openai:gpt-5.5',
      duration_ms: 1200,
      rework_count: 0,
    });
    expect(samples[1]).toMatchObject({
      planned_tier: 'small',
      actual_model_id: 'openai:gpt-5.5',
      duration_ms: 1400,
      rework_count: 1,
    });

    const rows = summarizeTaskRouting(samples);
    expect(rows).toEqual([
      expect.objectContaining({
        team_role: 'implementer',
        planned_tier: 'small',
        samples: 2,
        avg_duration_ms: 1300,
        avg_input_tokens: 110,
        avg_output_tokens: 60,
        avg_total_tokens: 170,
        avg_rework_count: 0.5,
        actual_models: ['openai:gpt-5.5'],
      }),
    ]);
  });

  it('reports attempts without an issue stream and keeps retries and missing metrics distinct', () => {
    const base = {
      mission_id: 'MSN-A',
      task_id: 'task',
      team_role: 'implementer',
      agent_id: 'worker',
      scope: { tier: 'public', mission_id: 'MSN-A' },
      task_model_hint: { tier: 'small', effort: 'low', model_id: 'example:small' },
      correlation_id: 'transport-retry',
      configured_model_id: 'example:configured',
    };
    const completed = {
      ...base,
      routing_attempt_id: 'B',
      decision: 'agent_runtime_ask_completed',
      model_id: 'example:served',
      model_identity_source: 'provider_reported',
      duration_ms: 40,
      total_tokens: 0,
      ts: '2026-11-01T00:03:00Z',
    };
    const samples = buildTaskRoutingSamples(
      [],
      [
        completed,
        {
          ...base,
          routing_attempt_id: 'A',
          decision: 'agent_runtime_ask_requested',
          ts: '2026-11-01T00:00:00Z',
        },
        {
          ...base,
          routing_attempt_id: 'B',
          decision: 'agent_runtime_ask_requested',
          ts: '2026-11-01T00:02:00Z',
        },
        completed, // replay
        {
          ...base,
          routing_attempt_id: 'A',
          decision: 'agent_runtime_ask_failed',
          ts: '2026-11-01T00:01:00Z',
        },
        {
          ...base,
          task_id: 'other',
          model_id: 'legacy-config',
          decision: 'agent_runtime_ask_completed',
          ts: '2026-11-01T00:04:00Z',
        },
      ]
    );
    expect(samples.map((row) => [row.status, row.rework_count, row.actual_model_id])).toEqual([
      ['failed', 0, undefined],
      ['completed', 1, 'example:served'],
      ['completed', 0, undefined],
    ]);
    expect(summarizeTaskRouting(samples)[0]).toMatchObject({
      samples: 3,
      observed_models: 1,
      completed: 2,
      failed: 1,
      avg_duration_ms: 40,
      avg_total_tokens: 0,
      avg_input_tokens: null,
      measurement_counts: { duration_ms: 1, total_tokens: 1, input_tokens: 0, output_tokens: 0 },
    });
  });

  it('correlates out-of-order scoped attempts and leaves ambiguous legacy completions unattributed', () => {
    const issue = {
      event_type: 'task_issued',
      mission_id: 'MSN-A',
      agent_id: 'worker',
      team_role: 'reviewer',
      payload: { task_model_hint: { tier: 'large', effort: 'high', model_id: 'planned' } },
    };
    const run = {
      decision: 'agent_runtime_ask_completed',
      mission_id: 'MSN-A',
      agent_id: 'worker',
      model_identity_source: 'provider_reported',
    };
    const samples = buildTaskRoutingSamples(
      [
        { ...issue, task_id: '1', scope: { tenant_slug: 'one' } },
        { ...issue, task_id: '2', scope: { tenant_slug: 'one' } },
        { ...issue, task_id: '1', scope: { tenant_slug: 'two' } },
        { ...issue, task_id: 'A' },
        { ...issue, task_id: 'B' },
      ],
      [
        { ...run, task_id: '2', scope: { tenant_slug: 'one' }, model_id: 'second' },
        { ...run, task_id: '1', scope: { tenant_slug: 'two' }, model_id: 'other-tenant' },
        { ...run, task_id: '1', scope: { tenant_slug: 'one' }, model_id: 'first' },
        { ...run, model_id: 'unattributed' },
      ]
    );
    expect(samples.map((row) => row.actual_model_id)).toEqual([
      'first',
      'second',
      'other-tenant',
      undefined,
      undefined,
    ]);
    expect(samples.map((row) => row.rework_count)).toEqual([0, 0, 0, null, null]);
  });

  it('keeps an ambiguous legacy issue separate from attempted work and exposes physical IDs', () => {
    const base = {
      mission_id: 'MSN-X',
      task_id: 'task',
      team_role: 'reviewer',
      agent_id: 'a',
      task_model_hint: { tier: 'large', effort: 'high', model_id: 'plan' },
    };
    const samples = buildTaskRoutingSamples(
      [{ ...base, event_type: 'task_issued' }],
      [
        { ...base, decision: 'agent_runtime_ask_completed', routing_attempt_id: 'first' },
        { ...base, decision: 'agent_runtime_ask_failed', routing_attempt_id: 'retry' },
      ]
    );
    expect(samples.map((s) => [s.routing_attempt_id, s.rework_count])).toEqual([
      [undefined, null],
      ['first', 0],
      ['retry', 1],
    ]);
    expect(summarizeTaskRouting(samples)[0]).toMatchObject({
      samples: 3,
      attempts: 2,
      issued_only: 1,
      completed: 1,
      failed: 1,
      avg_rework_count: 0.5,
    });
    expect(summarizeTaskRouting(samples.slice(0, 1))[0]).toMatchObject({
      attempts: 0,
      issued_only: 1,
      avg_rework_count: null,
    });
  });

  it('requires the selected tier and tenant even when another mission uses identical IDs', () => {
    const base = {
      agent_id: 'a',
      mission_id: 'MSN-X',
      task_id: 'same',
      team_role: 'r',
      decision: 'task_model_routing_completed',
      routing_attempt_id: 'same',
      task_model_hint: { tier: 'small', effort: 'low', model_id: 'planned' },
      model_identity_source: 'provider_reported',
    };
    const scope = { tier: 'confidential', tenant_slug: 'one', mission_id: 'MSN-X' } as const;
    const rows = buildTaskRoutingSamples(
      [],
      [
        { ...base, scope, model_id: 'ours' },
        { ...base, scope: { ...scope, tier: 'public' }, model_id: 'other-tier' },
        { ...base, scope: { ...scope, tenant_slug: 'two' }, model_id: 'other-tenant' },
        { ...base, scope: { ...scope, tenant_id: 'two' }, model_id: 'conflict' },
        { ...base, scope: { ...scope, mission_id: 'MSN-Y' }, model_id: 'other-mission' },
        { ...base, model_id: 'legacy-unpartitioned' },
      ],
      scope
    );
    expect(rows.map((row) => row.actual_model_id)).toEqual(['ours']);
    const personal = {
      ...base,
      scope: { tier: 'personal', mission_id: 'MSN-X' },
      model_id: 'personal',
    };
    expect(buildTaskRoutingSamples([], [personal], { tier: 'personal' })).toEqual([]);
    expect(
      buildTaskRoutingSamples([], [personal], { tier: 'personal', mission_id: 'MSN-X' })
    ).toHaveLength(1);
  });

  it('joins a redacted legacy issue to a completion with the same correlation and preserves lack of model proof', () => {
    const events = [
      {
        event_type: 'task_issued',
        mission_id: 'MSN-1',
        task_id: 'task-1',
        agent_id: 'a',
        team_role: 'r',
        correlation_id: 'a1',
      },
    ];
    const completions = [
      {
        decision: 'agent_runtime_ask_completed',
        mission_id: 'MSN-1',
        agent_id: 'a',
        correlation_id: 'a1',
        task_model_hint: { tier: 'standard', effort: 'medium', model_id: 'planned' },
        model_id: 'legacy',
      },
    ];
    expect(buildTaskRoutingSamples(events, completions)).toEqual([
      expect.objectContaining({
        configured_model_id: 'legacy',
        actual_model_id: undefined,
        planned_model_id: 'planned',
        team_role: 'r',
        status: 'completed',
      }),
    ]);
  });

  it('writes the summary payload to disk when requested', () => {
    const outputPath = pathResolver.sharedTmp(
      `public/shared/task-model-routing-${randomUUID()}.json`
    );
    try {
      writeTaskRoutingSummary({ samples: [], rows: [], outputPath });
      const parsed = JSON.parse(String(safeReadFile(outputPath, { encoding: 'utf8' })));
      expect(parsed).toEqual({ samples: [], rows: [] });
    } finally {
      safeRmSync(outputPath, { force: true });
    }
  });
});
