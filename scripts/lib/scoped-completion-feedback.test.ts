import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  currentScope: vi.fn(),
  detectAgent: vi.fn(),
  operator: vi.fn(),
  submit: vi.fn(),
}));
vi.mock('@agent/core/scope-context', () => ({ currentScope: mocks.currentScope }));
vi.mock('@agent/core/governance/cli-operator-principal', () => ({
  detectCliAgentPrincipal: mocks.detectAgent,
  resolveCliOperatorIdentity: mocks.operator,
}));
vi.mock('@agent/core/execution-feedback', () => ({ submitExecutionFeedback: mocks.submit }));
import { scopedCompletionFeedback } from './scoped-completion-feedback.js';

const scope = {
  tier: 'confidential' as const,
  tenant_slug: 'tenant-a',
  organization_id: 'org-a',
  project_id: 'project-a',
};
const input = {
  terminal: true,
  kind: 'track' as const,
  id: 'track-a',
  scope,
  argv: ['pnpm', 'project', 'track', 'result', 'track-a'],
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.currentScope.mockReturnValue(scope);
  mocks.operator.mockReturnValue({ principalId: 'user:owner', tenantRole: 'owner' });
});

it('returns a runnable evaluation and binds it to the completed result', () => {
  const result = scopedCompletionFeedback(input);
  expect(result.feedback_actions?.helpful).toEqual([...input.argv, '--outcome', 'helpful']);
  scopedCompletionFeedback({ ...input, outcome: 'helpful' });
  expect(mocks.submit).toHaveBeenCalledWith(
    expect.objectContaining({ correlation_id: 'track-a', scope, outcome: 'satisfied' }),
    { replaceCorrelated: true }
  );
});

it('refuses pending results, another organization and agent submission', () => {
  const rating = { ...input, outcome: 'missed' };
  expect(() => scopedCompletionFeedback({ ...rating, terminal: false })).toThrow(/UNAVAILABLE/);
  mocks.currentScope.mockReturnValueOnce({ ...scope, organization_id: 'org-b' });
  expect(() => scopedCompletionFeedback(rating)).toThrow(/UNAVAILABLE/);
  mocks.detectAgent.mockReturnValue('agent:fixture');
  expect(() => scopedCompletionFeedback(rating)).toThrow(/UNAVAILABLE/);
  expect(mocks.submit).not.toHaveBeenCalled();
});
