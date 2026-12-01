import { withExecutionContext } from '@agent/core/authority';
import { pathResolver } from '@agent/core/path-resolver';
import { safeRmSync } from '@agent/core/secure-io';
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
    vi.mocked(loadApprovalRequest).mockReturnValue({
      ...request,
      title: 'Changed after the decision',
    });
    expect(await runApprovalInbox(args)).toEqual({ status: 'unavailable' });
    vi.mocked(loadApprovalRequest).mockReturnValue(null);
    expect(await runApprovalInbox(args)).toEqual({ status: 'unavailable' });
  });

  it('reads a decision persisted by the native approval store', async () => {
    const store = await vi.importActual<typeof import('@agent/core/governance/approval-store')>(
      '@agent/core/governance/approval-store'
    );
    const scope = {
      tier: 'confidential' as const,
      tenant_slug: 'explain-store-fixture',
      mission_id: 'mission-fixture',
    };
    const request = store.createApprovalRequest('mission_controller', {
      channel: 'terminal',
      threadTs: 'ontology-fixture',
      correlationId: 'ontology-fixture',
      requestedBy: 'user:requester',
      scope: { ...scope, scope_kind: 'mission' },
      tenantActive: true,
      draft: { title: 'Publish reviewed release', summary: 'Isolated approval history fixture' },
    });
    const digest = computeApprovalPresentedDigest(request);
    const args = ['explain', '--channel', request.storageChannel, '--id', request.id];
    vi.mocked(currentScope).mockReturnValue(scope);
    vi.mocked(loadApprovalRequest).mockImplementation(store.loadApprovalRequest);
    try {
      expect(await runApprovalInbox(args)).toEqual({ status: 'unavailable' });
      store.decideApprovalRequest('mission_controller', {
        channel: request.channel,
        requestId: request.id,
        decision: 'approved',
        decidedBy: 'user:owner',
        presentedDigest: digest,
      });
      expect(await runApprovalInbox(args)).toMatchObject({
        status: 'found',
        answer: { id: request.id, state: 'approved', version: digest, decidedBy: 'user:owner' },
      });
    } finally {
      vi.mocked(loadApprovalRequest).mockReset();
      vi.mocked(currentScope).mockReset();
      withExecutionContext('mission_controller', () =>
        safeRmSync(
          pathResolver.rootResolve(
            store.tenantApprovalPartitionLogicalRoot({
              kind: 'tenant',
              tier: scope.tier,
              tenant_slug: scope.tenant_slug,
            })
          ),
          { recursive: true, force: true }
        )
      );
    }
  });

  it('guides an unscoped operator without reading an approval', async () => {
    vi.mocked(currentScope).mockReturnValue({ tier: 'public' });
    vi.mocked(loadApprovalRequest).mockClear();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runApprovalInbox(['explain', '--channel', 'terminal', '--id', 'r1']);
      expect(process.exitCode).toBe(2);
      expect(errors.mock.calls.flat().join(' ')).toContain('pnpm scope show');
      expect(loadApprovalRequest).not.toHaveBeenCalled();
    } finally {
      process.exitCode = undefined;
      errors.mockRestore();
      vi.mocked(currentScope).mockReset();
    }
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
