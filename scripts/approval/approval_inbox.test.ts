import { describe, expect, it, vi } from 'vitest';
import {
  loadApprovalRequest,
  type ApprovalRequestRecord,
} from '@agent/core/governance/approval-store';
import { computeApprovalPresentedDigest } from '@agent/core/governance/approval-presentation';
import { currentScope } from '@agent/core/scope-context';
import { formatVetoTick, runApprovalInbox } from './approval_inbox.js';

vi.mock('@agent/core/governance/approval-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/governance/approval-store')>()),
  loadApprovalRequest: vi.fn(),
}));
vi.mock('@agent/core/scope-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/scope-context')>()),
  currentScope: vi.fn(),
}));

function record(id: string, title: string): ApprovalRequestRecord {
  return { id, title } as ApprovalRequestRecord;
}

describe('approval_inbox', () => {
  it('formats a veto tick with every outcome and its errors', () => {
    const text = formatVetoTick({
      proceeded: [record('a', 'Merge PR 1')],
      fellBack: [record('b', 'Merge PR 2')],
      shadowElapsed: [record('c', 'Merge PR 3')],
      errors: [{ requestId: 'd', error: 'expired' }],
    });
    expect(text).toContain('proceeded: 1, fell back to a decision: 1, shadow elapsed: 1');
    expect(text).toContain('needs decision (undelivered): Merge PR 2 (b)');
    expect(text).toContain('- d: expired');
  });

  it('explains approval history through the scoped owner reader and hides mismatches', async () => {
    const scope = {
      tier: 'confidential' as const,
      tenant_slug: 'explain-test',
      project_id: 'project-a',
      mission_id: 'mission-a',
    };
    const request: ApprovalRequestRecord = {
      id: 'r1',
      storageChannel: 'terminal',
      channel: 'terminal',
      status: 'approved',
      kind: 'mission_gate',
      threadTs: 'thread',
      correlationId: 'correlation',
      title: 'Publish reviewed release',
      summary: 'Publish the reviewed version',
      requestedAt: '2026-12-01T00:00:00Z',
      requestedBy: 'user:requester',
      decidedAt: '2026-12-01T00:01:00Z',
      decidedBy: 'user:owner',
      scope: { ...scope, scope_kind: 'project' },
    };
    request.verifiedPresentedDigest = computeApprovalPresentedDigest(request);
    vi.mocked(currentScope).mockReturnValue(scope);
    vi.mocked(loadApprovalRequest).mockReturnValue(request);
    const args = ['explain', '--channel', 'terminal', '--id', 'r1'];
    expect(await runApprovalInbox(args)).toMatchObject({
      status: 'found',
      answer: { id: 'r1', state: 'approved', version: request.verifiedPresentedDigest },
    });
    expect(loadApprovalRequest).toHaveBeenCalledWith('terminal', 'r1', { scope });
    vi.mocked(loadApprovalRequest).mockReturnValue({
      ...request,
      scope: { ...request.scope!, project_id: 'private-project' },
    });
    expect(await runApprovalInbox(args)).toEqual({ status: 'unavailable' });
    vi.mocked(loadApprovalRequest).mockReturnValue(null);
    expect(await runApprovalInbox(args)).toEqual({ status: 'unavailable' });
  });

  it('rejects unknown commands and bad --hours before reading the store', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.exitCode = undefined;
    try {
      expect(await runApprovalInbox(['merge'])).toBeUndefined();
      expect(process.exitCode).toBe(2);
      process.exitCode = undefined;
      expect(await runApprovalInbox(['digest', '--hours', '0'])).toBeUndefined();
      expect(process.exitCode).toBe(2);
    } finally {
      process.exitCode = undefined;
      errors.mockRestore();
    }
  });
});
