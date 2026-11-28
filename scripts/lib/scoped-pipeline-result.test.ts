import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  scope: vi.fn(),
  load: vi.fn(),
  findMission: vi.fn(),
  personalScope: vi.fn(),
  submitFeedback: vi.fn(),
}));
vi.mock('@agent/core/scope-envelope', () => ({
  currentScopeEnvelope: () => undefined,
  runtimeScopeIdentity: mocks.scope,
}));
vi.mock('@agent/core/pipeline/pipeline-run-journal', () => ({
  loadPipelineRunJournal: mocks.load,
}));
vi.mock('@agent/core/path-resolver', () => ({ findMissionPath: mocks.findMission }));

vi.mock('./personal-feedback-scope.js', () => ({
  verifiedPersonalFeedbackScope: mocks.personalScope,
}));
vi.mock('@agent/core/governance/cli-operator-principal', () => ({
  detectCliAgentPrincipal: () => undefined,
  resolveCliOperatorIdentity: () => ({ principalId: 'user:fixture' }),
}));
vi.mock('@agent/core/execution-feedback', () => ({
  submitExecutionFeedback: mocks.submitFeedback,
}));

import { runPipelineResultCommand } from '../pipeline/pipeline-result-command.js';
import { loadScopedPipelineResult } from './scoped-pipeline-result.js';

const scope = { tier: 'confidential', tenant_slug: 'tenant-a', organization_id: 'org-a' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.scope.mockReturnValue(scope);
});

it('returns the outcome from the journal in the selected scope', () => {
  mocks.load.mockReturnValue({
    started: { execution_authority: { scope } },
    finished: { status: 'succeeded' },
  });
  expect(loadScopedPipelineResult('run-a').journal.finished?.status).toBe('succeeded');
  expect(mocks.load).toHaveBeenCalledWith('run-a', undefined, {
    tier: 'confidential',
    tenantSlug: 'tenant-a',
  });
});

it('does not distinguish a foreign organization from a missing run', () => {
  mocks.load.mockReturnValueOnce({
    started: { execution_authority: { scope: { ...scope, organization_id: 'org-b' } } },
  });
  mocks.load.mockImplementationOnce(() => {
    throw new Error('journal path not found');
  });
  for (const id of ['foreign-run', 'missing-run']) {
    expect(() => loadScopedPipelineResult(id)).toThrow(
      '[PIPELINE_RESULT] Run not found in the selected scope'
    );
  }
});

it('reads CLI runs from the selected mission and still checks the recorded authority', () => {
  const selected = { ...scope, mission_id: 'mission-a' };
  mocks.scope.mockReturnValue(selected);
  expect(() => loadScopedPipelineResult('mission-run')).toThrow(
    'Run not found in the selected scope'
  );
  expect(mocks.load).not.toHaveBeenCalled();
  mocks.findMission.mockReturnValue('/fixture/mission-a');
  mocks.load
    .mockReturnValueOnce({ started: { execution_authority: { scope: selected } } })
    .mockReturnValueOnce({
      started: { execution_authority: { scope: { ...selected, mission_id: 'mission-b' } } },
    });

  expect(loadScopedPipelineResult('mission-run').scope).toEqual(selected);
  expect(() => loadScopedPipelineResult('mission-run')).toThrow(
    'Run not found in the selected scope'
  );
  expect(mocks.load.mock.calls).toEqual([
    ['mission-run', 'mission-a', undefined],
    ['mission-run', 'mission-a', undefined],
  ]);
});

it('opens personal results only for the verified journal owner and returns an owner-bound feedback scope', () => {
  const selected = { tier: 'personal', session_id: 'personal-session' };
  const feedbackScope = {
    tier: 'personal',
    owner_nhi: 'user:fixture',
    promotion_policy: 'same_scope',
  };
  mocks.scope.mockReturnValue(selected);
  const notFound = 'Run not found in the selected scope';
  expect(() => loadScopedPipelineResult('personal')).toThrow(notFound);
  expect(mocks.load).not.toHaveBeenCalled();
  mocks.personalScope.mockReturnValue(feedbackScope);
  mocks.load.mockReturnValueOnce({
    started: { execution_authority: { scope: selected, nhi_id: 'user:someone-else' } },
  });
  expect(() => loadScopedPipelineResult('personal')).toThrow(notFound);
  mocks.load.mockReturnValue({
    started: { execution_authority: { scope: selected, nhi_id: feedbackScope.owner_nhi } },
    finished: { status: 'succeeded' },
  });
  expect(loadScopedPipelineResult('personal')).toMatchObject({ scope: selected, feedbackScope });
});

it('submits only owner-bound personal feedback and keeps its review command in personal scope', async () => {
  const selected = { tier: 'personal' };
  const feedbackScope = {
    tier: 'personal',
    owner_nhi: 'user:fixture',
    promotion_policy: 'same_scope',
  };
  mocks.scope.mockReturnValue(selected);
  mocks.personalScope.mockReturnValue(feedbackScope);
  mocks.load.mockReturnValue({
    run_id: 'personal-run',
    started: {
      pipeline_id: 'fixture',
      execution_authority: { scope: selected, nhi_id: feedbackScope.owner_nhi },
    },
    finished: { status: 'succeeded' },
  });
  const print = vi.fn();
  await runPipelineResultCommand('personal-run', 'missed', true, print);
  expect(mocks.submitFeedback).not.toHaveBeenCalled();
  mocks.submitFeedback.mockReturnValue({
    review_argv: ['pnpm', 'kyberion', 'improvements', '--review', 'fixture-candidate'],
  });
  await runPipelineResultCommand('personal-run', 'missed', false, print);
  expect(mocks.submitFeedback).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      correlation_id: 'personal-run',
      outcome: 'dissatisfied',
      scope: feedbackScope,
    }),
    expect.objectContaining({ replaceCorrelated: true })
  );
  expect(print.mock.lastCall![0].feedback.review_argv.at(-1)).toBe('--personal');
});
