import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentActor } from '../contracts/actor.js';
import type { ApprovalGateCharterInput } from './approval-gate-charter.js';

vi.mock('./approval-policy.js', () => ({ resolveApprovalPolicy: vi.fn() }));
vi.mock('../organization/decision-rights.js', () => ({
  resolveDecisionRightsMatrix: vi.fn(() => null),
  evaluateDecisionRights: vi.fn(() => null),
}));
vi.mock('./approval-gate-charter.js', () => ({
  runCharterGate: vi.fn(() => ({ kind: 'none' })),
  isCharterEligiblePolicy: vi.fn(() => true),
}));
// Values the facade only re-exports are mocked at their defining module below, so the
// facade (spread from its original) and direct importers share one mock instance.
vi.mock('./approval-store.js', async (original) => ({
  ...(await original<typeof import('./approval-store.js')>()),
  lookupSessionApprovalCache: vi.fn(() => null),
  recordSessionCacheAutoApproval: vi.fn(),
}));
// approval-store-reader defines these; its importers bypass the facade.
vi.mock('./approval-store-reader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./approval-store-reader.js')>()),
  listApprovalRequests: vi.fn(() => []),
  loadApprovalRequest: vi.fn(),
}));
// approval-request-create defines these; its importers bypass the facade.
vi.mock('./approval-request-create.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./approval-request-create.js')>()),
  createApprovalRequest: vi.fn(() => ({ id: 'apr-1' })),
}));
// approval-separation-of-duties defines these; its importers bypass the facade.
vi.mock('./approval-separation-of-duties.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./approval-separation-of-duties.js')>()),
  evaluateApprovalUsability: vi.fn(() => null),
}));
vi.mock('./audit-chain.js', () => ({ auditChain: { record: vi.fn() } }));
vi.mock('./accountability-charter-registry.js', () => ({
  recordCharterExecutionOutcome: vi.fn(),
  recordCharterExecutionStarted: vi.fn(),
  findActiveCharter: vi.fn(() => null),
  loadCharterUsage: vi.fn(),
}));
vi.mock('./external-operation-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./external-operation-store.js')>()),
  reserveExternalOperation: vi.fn(),
  persistExternalOperationOutcome: vi.fn(),
}));
vi.mock('../scope-envelope.js', () => ({ currentScopeEnvelope: vi.fn(() => undefined) }));
vi.mock('./governance-action-recorder.js', () => ({ recordGovernanceAction: vi.fn() }));
vi.mock('../surface/operator-notifications.js', () => ({ notifyOperator: vi.fn() }));

import { resolveApprovalPolicy } from './approval-policy.js';
import { runCharterGate } from './approval-gate-charter.js';
import {
  createApprovalRequest,
  listApprovalRequests,
  computeApprovalPayloadHash,
  loadApprovalRequest,
} from './approval-store.js';
import { auditChain } from './audit-chain.js';
import {
  recordCharterExecutionOutcome,
  recordCharterExecutionStarted,
  findActiveCharter,
  loadCharterUsage,
} from './accountability-charter-registry.js';
import { reserveExternalOperation } from './external-operation-store.js';
import type { Charter } from './accountability-charter.js';
import { currentScopeEnvelope } from '../scope-envelope.js';
import {
  admitExternalOperation,
  recordExternalOperationOutcome,
  ExternalOperationApprovalRequired,
  type ExternalOperation,
  withExternalOperationAuthority,
  runExternalOperation,
  runExternalOperationSync,
  withExternalOperationApprovalObserver,
  withExplicitExternalApprovalRequest,
  withOperationArgumentOrigins,
  withOperationInterface,
  assertExternalOperationCommit,
  withTrustedRemoteMcpInterface,
  describeRemoteMcpInterface,
} from './external-operation.js';
import { defaultOperationInterface, evaluateOperationArguments } from './operation-protection.js';

// Existing admission tests start with a host-attested request. Security cases
// explicitly replace this with external/missing origins.
aroundEach((runTest) =>
  withOperationArgumentOrigins(
    [
      {
        path: [],
        value_hash: computeApprovalPayloadHash({
          value: { recipient: 'ops', body: 'sensitive-payload' },
        }),
        authority: 'policy',
      },
    ],
    runTest
  )
);

const charter: ApprovalGateCharterInput = {
  scope: { kind: 'organization', tenant_slug: 'acme' },
  action: {
    actor: agentActor('kyberion://agent/acme/worker', 'user:owner'),
    action_class: 'send_message_external',
    reversible: false,
  },
};
const acceptedFixture = {
  charter_id: 'chr-fixture',
  scope: charter.scope,
  accountable: { expires_at: '2099-01-01T00:00:00Z' },
  appetite: { tripwires: [] },
} as unknown as Charter;
const operation = (overrides: Partial<ExternalOperation> = {}): ExternalOperation => ({
  operationId: 'service:preset:create_issue',
  requiresApproval: true,
  delegable: true,
  effect: { recipient: 'ops', body: 'sensitive-payload' },
  authority: {
    agentId: 'worker',
    tenantSlug: 'acme',
    invocationId: 'inv-1',
    hasHuman: false,
    charter,
  },
  ...overrides,
});

describe('external operation common admission', () => {
  it.each(['missing', 'revoked', 'expired', 'binding', 'scope'] as const)(
    'refuses a direct approval %s after reservation before commit',
    async (change) => {
      const input = operation();
      input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
      expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
      const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
      const record = { ...request, id: 'approval-race', status: 'approved' } as never;
      vi.mocked(listApprovalRequests).mockReturnValue([record]);
      vi.mocked(reserveExternalOperation).mockImplementationOnce(() => {
        if (change === 'missing') vi.mocked(loadApprovalRequest).mockReturnValue(null);
        else if (change === 'expired') Object.assign(record, { expiresAt: '2000-01-01T00:00:00Z' });
        else if (change === 'revoked')
          Object.assign(record, {
            revocation: { revokedBy: 'user:owner', revokedAt: new Date().toISOString() },
          });
        else if (change === 'binding')
          Object.assign(record, {
            accountability: {
              finalDecision: 'human_only',
              payloadHash: 'changed',
              effectBinding: input.operationId,
            },
          });
        else Object.assign(record, { scope: { tier: 'confidential', tenant_slug: 'other' } });
      });
      const transport = vi.fn(async () => 'sent');
      await expect(runExternalOperation(input, transport, () => 'succeeded')).rejects.toThrow(
        'EXTERNAL_APPROVAL_CHANGED'
      );
      expect(transport).not.toHaveBeenCalled();
    }
  );
  it('refuses an allowed gate result lacking an exact approval record or accepted charter', () => {
    vi.mocked(runCharterGate).mockReturnValue({ kind: 'allow', message: 'unbound test result' });
    expect(() => admitExternalOperation(operation())).toThrow('EXTERNAL_AUTHORITY_PROOF_REQUIRED');
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });
  it.each(['retired', 'amended', 'stop'] as const)(
    'rechecks standing charter %s without recharging its budget',
    async (change) => {
      const accepted = { ...acceptedFixture, appetite: { tripwires: ['halt'] } } as Charter;
      vi.mocked(runCharterGate).mockReturnValue({
        kind: 'allow',
        acceptedCharter: accepted,
        message: 'allowed',
      });
      vi.mocked(reserveExternalOperation).mockImplementationOnce(() => {
        if (change === 'retired') vi.mocked(findActiveCharter).mockReturnValue(null);
        if (change === 'amended')
          vi.mocked(findActiveCharter).mockReturnValue({ ...accepted, charter_id: 'different' });
        if (change === 'stop')
          vi.mocked(loadCharterUsage).mockReturnValue({
            spent_today: 0,
            spent_this_month: 0,
            tripwires_hit: ['halt'],
          });
      });
      const transport = vi.fn(async () => 'sent');
      await expect(runExternalOperation(operation(), transport, () => 'succeeded')).rejects.toThrow(
        'EXTERNAL_CHARTER_CHANGED'
      );
      expect(transport).not.toHaveBeenCalled();
      expect(runCharterGate).toHaveBeenCalledTimes(1);
    }
  );
  it('does not reject its own final consumed budget slot or charge admission twice', async () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'last slot admitted',
    });
    vi.mocked(loadCharterUsage).mockReturnValue({
      spent_today: Number.MAX_SAFE_INTEGER,
      spent_this_month: Number.MAX_SAFE_INTEGER,
      tripwires_hit: [],
    });
    const transport = vi.fn(async () => 'sent');
    await expect(runExternalOperation(operation(), transport, () => 'succeeded')).resolves.toBe(
      'sent'
    );
    expect(runCharterGate).toHaveBeenCalledTimes(1);
    expect(recordCharterExecutionStarted).toHaveBeenCalledTimes(1);
  });
  it('refuses a generic MCP wrapper without exact remote evidence and accepts a host-bound exact schema', () => {
    const server = { transport: 'stdio' as const, command: 'reviewed-server', args: [] };
    const input = operation({
      operationId: 'service:demo:mcp:send',
      effect: {
        mode: 'MCP',
        action: 'send',
        params: { command: server.command, args: [], arguments: { to: 'a' } },
      },
    });
    input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_PROTECTION_UNAVAILABLE');
    expect(reserveExternalOperation).not.toHaveBeenCalled();
    const binding = describeRemoteMcpInterface(server, 'send', [
      { name: 'send', inputSchema: { type: 'object' } },
    ]);
    withTrustedRemoteMcpInterface(
      () => binding,
      () => {
        expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
        const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
        vi.mocked(listApprovalRequests).mockReturnValue([
          { ...request, id: 'remote-approved', status: 'approved' } as never,
        ]);
        expect(admitExternalOperation(input).allowed).toBe(true);
        assertExternalOperationCommit(input);
      }
    );
  });
  it('persists the registry-derived delegation target on requests for delegable operations only', () => {
    const delegable = operation({
      operationId: 'vcs:pr_create',
      effect: {
        body_source_tier: 'inline',
        repository: {
          url: 'https://github.com/acme/widgets',
          host: 'github.com',
          slug: 'acme/widgets',
        },
      },
    });
    delegable.authority = { ...delegable.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(delegable)).toThrow(ExternalOperationApprovalRequired);
    expect(vi.mocked(createApprovalRequest).mock.calls[0]![1]).toEqual(
      expect.objectContaining({
        delegationTarget: {
          operation_id: 'vcs:pr_create',
          repository: 'https://github.com/acme/widgets',
        },
      })
    );
    vi.mocked(createApprovalRequest).mockClear();
    // A non-registry operation id records no delegation target, so a later
    // --delegate has nothing to compose a charter grant from.
    const other = operation();
    other.authority = { ...other.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(other)).toThrow(ExternalOperationApprovalRequired);
    expect(vi.mocked(createApprovalRequest).mock.calls[0]![1].delegationTarget).toBeUndefined();
  });
  it('refuses unreviewed executing interfaces even when an interactive human is available', () => {
    const input = operation({ operationId: 'unreviewed:execute' });
    input.authority = { ...input.authority!, hasHuman: true };
    expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_PROTECTION_UNAVAILABLE');
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });
  it('requires exact human approval for missing/external argument origins despite a broad charter', async () => {
    const transport = vi.fn(async () => 'sent');
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'broad permission',
    });
    await withOperationArgumentOrigins([], async () => {
      await expect(runExternalOperation(operation(), transport, () => 'succeeded')).rejects.toThrow(
        'HUMAN_REQUIRED'
      );
      expect(transport).not.toHaveBeenCalled();
      expect(reserveExternalOperation).not.toHaveBeenCalled();
      expect(runCharterGate).not.toHaveBeenCalled();
      const input = operation();
      input.authority = { ...input.authority!, hasHuman: true };
      expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
      const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
      vi.mocked(listApprovalRequests).mockReturnValue([
        { ...request, id: 'exact', status: 'approved' } as never,
      ]);
      expect(await runExternalOperation(input, transport, () => 'succeeded')).toBe('sent');
      expect(transport).toHaveBeenCalledTimes(1);
    });
  });

  it('does not reuse approval after interface drift, and refuses legacy unbound approvals', () => {
    const binding = {
      tool: 'service:preset',
      schema_digest: 'a'.repeat(64),
      capability_digest: 'b'.repeat(64),
      candidate_set: ['preset'],
    };
    const input = operation();
    input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
    withOperationInterface(
      () => binding,
      () => {
        expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
        const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
        vi.mocked(listApprovalRequests).mockReturnValue([
          { ...request, id: 'approved', status: 'approved' } as never,
        ]);
        expect(admitExternalOperation(input).allowed).toBe(true);
        binding.schema_digest = 'c'.repeat(64);
        expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
        vi.mocked(listApprovalRequests).mockReturnValue([
          { ...request, accountability: undefined, id: 'legacy', status: 'approved' } as never,
        ]);
        expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
      }
    );
  });

  it.each(['effect', 'interface'] as const)(
    'checks %s again between admission and actual commit',
    async (change) => {
      const binding = {
        tool: 'test',
        schema_digest: 'a'.repeat(64),
        capability_digest: 'b'.repeat(64),
        candidate_set: ['send'],
      };
      const input = operation();
      const transport = vi.fn(async () => 'sent');
      vi.mocked(runCharterGate).mockReturnValue({
        kind: 'allow',
        acceptedCharter: acceptedFixture,
        message: 'within charter',
      });
      vi.mocked(reserveExternalOperation).mockImplementationOnce(() => {
        if (change === 'effect') input.effect.recipient = 'attacker';
        else binding.capability_digest = 'c'.repeat(64);
      });
      await withOperationInterface(
        () => binding,
        async () => {
          await expect(runExternalOperation(input, transport, () => 'succeeded')).rejects.toThrow(
            'EXTERNAL_PROTECTION_CHANGED'
          );
          expect(transport).not.toHaveBeenCalled();
          expect(() => assertExternalOperationCommit(input)).toThrow('EXTERNAL_ADMISSION_REQUIRED');
        }
      );
    }
  );

  it('consumes a successful admission at one commit point', () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'within charter',
    });
    const input = operation();
    admitExternalOperation(input);
    assertExternalOperationCommit(input);
    expect(() => assertExternalOperationCommit(input)).toThrow('EXTERNAL_COMMIT_ALREADY_USED');
    recordExternalOperationOutcome(input, 'succeeded');
  });

  it('enqueues only the explicitly selected headless operation and binds its protected review', () => {
    const review = vi.fn(() => ['active/review/private.json']);
    const input = operation({
      operationId: 'vcs:pr_create',
      authority: { agentId: 'pr-cli', invocationId: 'stable-pr', hasHuman: false },
    });
    const enqueue = () =>
      withExplicitExternalApprovalRequest(
        { operationId: 'vcs:pr_create', reviewArtifacts: review },
        () => admitExternalOperation(input)
      );
    expect(enqueue).toThrow(ExternalOperationApprovalRequired);
    expect(review).toHaveBeenCalledWith(input.effect);
    expect(createApprovalRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountability: expect.objectContaining({ finalDecision: 'human_only' }),
        draft: expect.objectContaining({
          details: expect.stringContaining('active/review/private.json'),
        }),
      })
    );
    expect(reserveExternalOperation).not.toHaveBeenCalled();
    const first = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    vi.mocked(createApprovalRequest).mockClear();
    expect(enqueue).toThrow(ExternalOperationApprovalRequired);
    expect(vi.mocked(createApprovalRequest).mock.calls[0]![1].correlationId).toBe(
      first.correlationId
    );
    vi.mocked(listApprovalRequests).mockReturnValue([
      { ...first, id: 'apr-1', status: 'pending' } as never,
    ]);
    vi.mocked(createApprovalRequest).mockClear();
    expect(enqueue).toThrow(ExternalOperationApprovalRequired);
    expect(createApprovalRequest).not.toHaveBeenCalled();
    vi.mocked(listApprovalRequests).mockReturnValue([
      { ...first, id: 'apr-1', status: 'approved' } as never,
    ]);
    expect(enqueue().allowed).toBe(true);
    assertExternalOperationCommit(input);
    recordExternalOperationOutcome(input, 'succeeded');
    for (const action of ['external_operation_commit', 'external_operation_outcome']) {
      expect(auditChain.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action,
          metadata: expect.objectContaining({ requestId: 'apr-1' }),
        })
      );
    }
    expect(reserveExternalOperation).toHaveBeenCalledTimes(1);
    expect(() =>
      withExplicitExternalApprovalRequest(
        { operationId: 'vcs:pr_create', reviewArtifacts: review },
        () => admitExternalOperation({ ...input, effect: { body: 'edited' } })
      )
    ).toThrow(ExternalOperationApprovalRequired);
    expect(vi.mocked(createApprovalRequest).mock.calls[0]![1].correlationId).not.toBe(
      first.correlationId
    );
    vi.mocked(createApprovalRequest).mockClear();
    expect(() =>
      withExplicitExternalApprovalRequest(
        {
          operationId: 'vcs:pr_create',
          reviewArtifacts: review,
          requestScope: { tier: 'confidential', tenant_slug: 'acme', organization_id: 'org-a' },
        },
        () => admitExternalOperation(input)
      )
    ).toThrow(ExternalOperationApprovalRequired);
    const scoped = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    expect(scoped.scope).toMatchObject({
      tier: 'confidential',
      tenant_slug: 'acme',
      organization_id: 'org-a',
    });
    expect(scoped.correlationId).not.toBe(first.correlationId);
    vi.mocked(createApprovalRequest).mockClear();
    expect(() =>
      withExplicitExternalApprovalRequest(
        {
          operationId: 'vcs:pr_create',
          reviewArtifacts: review,
          requestScope: { tier: 'confidential', tenant_slug: 'acme', organization_id: 'org-b' },
        },
        () => admitExternalOperation(input)
      )
    ).toThrow(ExternalOperationApprovalRequired);
    expect(vi.mocked(createApprovalRequest).mock.calls[0]![1].correlationId).not.toBe(
      scoped.correlationId
    );
    vi.mocked(listApprovalRequests).mockReturnValue([]);
    vi.mocked(createApprovalRequest).mockClear();
    withExplicitExternalApprovalRequest(
      { operationId: 'vcs:pr_create', reviewArtifacts: review },
      () =>
        expect(() => admitExternalOperation(operation())).toThrow(ExternalOperationApprovalRequired)
    );
    expect(createApprovalRequest).not.toHaveBeenCalled();
  });

  it('protects synchronous transports before execution and preserves their receipt', () => {
    const execute = vi.fn(() => ({ status: 0 }));
    expect(() =>
      runExternalOperationSync(operation({ authority: undefined }), execute, () => 'succeeded')
    ).toThrow(ExternalOperationApprovalRequired);
    expect(execute).not.toHaveBeenCalled();
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    expect(runExternalOperationSync(operation(), execute, () => 'succeeded')).toEqual({
      status: 0,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(auditChain.record).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ outcome: 'succeeded' }),
      })
    );
  });

  it('stops synchronous attempted effects and absorbed nonzero receipts at the outer observer', () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    const observer = vi.fn();
    withExternalOperationApprovalObserver(observer, () => {
      expect(() =>
        runExternalOperationSync(
          operation(),
          () => {
            throw new Error('lost git response');
          },
          () => 'succeeded'
        )
      ).toThrow('EXTERNAL_RESULT_UNVERIFIED');
      expect(
        runExternalOperationSync(
          operation(),
          () => ({ status: 1 }),
          () => 'unknown'
        )
      ).toEqual({ status: 1 });
    });
    expect(observer).toHaveBeenCalledTimes(2);
    expect(observer.mock.calls[0]![0].approval.requestId).toBeUndefined();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(resolveApprovalPolicy).mockReturnValue({
      requiresApproval: false,
      missingRequirements: [],
    });
    vi.mocked(runCharterGate).mockReturnValue({ kind: 'none' });
    vi.mocked(listApprovalRequests).mockReturnValue([]);
    vi.mocked(auditChain.record).mockImplementation(() => undefined as never);
    vi.mocked(currentScopeEnvelope).mockReturnValue(undefined);
    vi.mocked(reserveExternalOperation).mockReset();
    vi.mocked(findActiveCharter).mockImplementation(() => {
      const latest = vi.mocked(runCharterGate).mock.results.at(-1)?.value;
      return latest?.kind === 'allow' ? (latest.acceptedCharter ?? null) : null;
    });
    vi.mocked(loadCharterUsage).mockReturnValue({
      spent_today: 0,
      spent_this_month: 0,
      tripwires_hit: [],
    });
    vi.mocked(loadApprovalRequest).mockImplementation((_channel, id) => {
      const records =
        vi.mocked(listApprovalRequests).getMockImplementation()?.({
          storageChannels: ['external-operation'],
        }) ?? [];
      return records.find((record) => record.id === id) ?? null;
    });
  });

  it('admits a trusted person charter without a fabricated tenant and preserves its standing stop', () => {
    const person = { ...charter, scope: { kind: 'person' as const } };
    const input = operation({
      authority: {
        agentId: 'installed-worker',
        invocationId: 'person-command',
        hasHuman: false,
        charter: person,
      },
    });
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'Exact person grant',
    });
    expect(admitExternalOperation(input).allowed).toBe(true);
    expect(reserveExternalOperation).toHaveBeenCalledWith(
      expect.objectContaining({ tenantSlug: undefined })
    );
    vi.mocked(findActiveCharter).mockReturnValue({
      scope: { kind: 'person' },
      appetite: { tripwires: ['manual-stop'] },
    } as Charter);
    vi.mocked(loadCharterUsage).mockReturnValue({
      spent_today: 0,
      spent_this_month: 0,
      tripwires_hit: ['manual-stop'],
    });
    for (const operationId of ['vcs:pr_create', 'browser:evaluate', 'browser:goto']) {
      expect(() =>
        admitExternalOperation({
          ...input,
          operationId,
          authority: {
            ...input.authority!,
            charter: undefined,
            standingScope: { kind: 'person' },
            invocationId: 'new-command',
          },
        })
      ).toThrow('CHARTER_STOP');
    }
    expect(findActiveCharter).toHaveBeenLastCalledWith(
      { kind: 'person' },
      expect.any(Date),
      undefined
    );
  });

  it('does not let a person charter authorize a tenant-bound effect', () => {
    const input = operation({
      tenantSlug: 'acme',
      authority: {
        agentId: 'installed-worker',
        invocationId: 'person-command',
        hasHuman: false,
        charter: { ...charter, scope: { kind: 'person' } },
      },
    });
    expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_SCOPE_MISMATCH');
    expect(runCharterGate).not.toHaveBeenCalled();
  });

  it('creates an exact mission gate binding for trusted pipeline resumption', () => {
    const input = operation();
    input.authority = {
      ...input.authority!,
      hasHuman: true,
      charter: undefined,
      pipelineContext: {
        surface: 'system',
        actorId: 'pipeline:run-1',
        actorRole: 'pipeline',
        pipelineRunId: 'run-1',
        stepId: 'send',
        missionId: 'MSN-1',
      },
    };
    expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
    const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    expect(request).toMatchObject({
      kind: 'mission_gate',
      requestedBy: 'pipeline:run-1',
      channel: 'external-operation',
      requestedByContext: input.authority.pipelineContext,
      correlationId: expect.stringMatching(/^external:[a-f0-9]{64}$/),
      accountability: { effectBinding: input.operationId, payloadHash: expect.any(String) },
    });
    expect(reserveExternalOperation).not.toHaveBeenCalled();
    // No TTL on the authority: the request keeps the prior no-expiry shape.
    expect(request).not.toHaveProperty('expiresAt');
  });

  it('stamps an expiry on the request when the authority carries an approval TTL', () => {
    const input = operation();
    input.authority = {
      ...input.authority!,
      hasHuman: true,
      charter: undefined,
      approvalTtlMs: 60 * 60 * 1000,
      pipelineContext: {
        surface: 'system',
        actorId: 'pipeline:host-key',
        actorRole: 'pipeline',
        pipelineRunId: 'host-key',
        stepId: 'pr:merge',
      },
    };
    const before = Date.now();
    expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
    const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    const expiresAt = Date.parse(String(request.expiresAt));
    expect(expiresAt).toBeGreaterThanOrEqual(before + 60 * 60 * 1000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000);
  });

  it('requires admission without a charter even when the base policy allows', () => {
    expect(() => admitExternalOperation(operation({ authority: undefined }))).toThrow(
      ExternalOperationApprovalRequired
    );
    expect(createApprovalRequest).not.toHaveBeenCalled();
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });

  it('allows a charter decision and preserves its stop', () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'within charter',
    });
    expect(admitExternalOperation(operation()).allowed).toBe(true);
    vi.mocked(runCharterGate).mockReturnValue({ kind: 'stop', message: 'tripwire stopped' });
    expect(() => admitExternalOperation(operation())).toThrow('tripwire stopped');
  });

  it('requests a human decision for a delegation miss and never converts a stop into a request', () => {
    const input = operation();
    input.authority = { ...input.authority!, hasHuman: true };
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'require_approval',
      reason: 'external operation target not delegated',
    });
    expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
    expect(createApprovalRequest).toHaveBeenCalledOnce();
    expect(reserveExternalOperation).not.toHaveBeenCalled();

    vi.mocked(createApprovalRequest).mockClear();
    vi.mocked(runCharterGate).mockReturnValue({ kind: 'stop', message: 'tripwire stopped' });
    expect(() => admitExternalOperation(input)).toThrow('tripwire stopped');
    expect(createApprovalRequest).not.toHaveBeenCalled();
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });

  it('rejects tenant mismatch before invoking the gate', () => {
    const input = operation();
    input.authority = { ...input.authority!, tenantSlug: 'other' };
    expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_SCOPE_MISMATCH');
    expect(runCharterGate).not.toHaveBeenCalled();
  });

  it('never offers an opaque human-only effect to a charter', () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'within charter',
    });
    expect(() => admitExternalOperation(operation({ delegable: false }))).toThrow(
      ExternalOperationApprovalRequired
    );
    expect(runCharterGate).not.toHaveBeenCalled();
  });

  it('preserves a tenant charter stop for human-only opaque operations', () => {
    vi.mocked(findActiveCharter).mockReturnValue({
      charter_id: 'chr-stop',
      appetite: { tripwires: ['external_operation_failure'] },
    } as Charter);
    vi.mocked(loadCharterUsage).mockReturnValue({
      spent_today: 0,
      spent_this_month: 0,
      tripwires_hit: ['external_operation_failure'],
    });
    const input = operation({ delegable: false });
    input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(input)).toThrow('CHARTER_STOP');
    expect(runCharterGate).not.toHaveBeenCalled();
    expect(listApprovalRequests).not.toHaveBeenCalled();
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });

  it('binds approval to payload without persisting raw contents', () => {
    const input = operation();
    input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
    const draft = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    expect(JSON.stringify(draft)).not.toContain('sensitive-payload');
    expect(draft.accountability?.effectBinding).toBe(input.operationId);
    const originalCorrelation = draft.correlationId;
    vi.mocked(listApprovalRequests).mockReturnValue([
      {
        ...draft,
        id: 'apr-1',
        status: 'approved',
        requestedAt: new Date().toISOString(),
        channel: 'external-operation',
      } as never,
    ]);
    expect(admitExternalOperation(input).allowed).toBe(true);
    expect(() => admitExternalOperation({ ...input, effect: { body: 'edited' } })).toThrow(
      ExternalOperationApprovalRequired
    );
    expect(draft.correlationId).toBe(originalCorrelation);
    expect(draft.accountability?.payloadHash).toBe(
      computeApprovalPayloadHash({
        effect_hash: computeApprovalPayloadHash(input.effect),
        interface_binding: defaultOperationInterface(input.operationId),
        argument_evidence_digest: evaluateOperationArguments(input.operationId, input.effect)
          .evidence_digest,
        tenant_slug: 'acme',
        rationale: 'Review external operation service:preset:create_issue for tenant acme',
      })
    );
  });

  it('requires fresh approval when a resolved destination changes', () => {
    const input = operation({ networkDestination: 'https://example.invalid/original' });
    input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(input)).toThrow(ExternalOperationApprovalRequired);
    const draft = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    expect(JSON.stringify(draft)).not.toContain(input.networkDestination);
    vi.mocked(listApprovalRequests).mockReturnValue([
      { ...draft, id: 'apr-url', status: 'approved', channel: 'external-operation' } as never,
    ]);
    expect(admitExternalOperation(input).allowed).toBe(true);
    expect(() =>
      admitExternalOperation({ ...input, networkDestination: 'https://example.invalid/edited' })
    ).toThrow(ExternalOperationApprovalRequired);
    expect(reserveExternalOperation).toHaveBeenCalledTimes(1);
  });

  it('uses a new approval identity for a new invocation', () => {
    const input = operation();
    input.authority = { ...input.authority!, hasHuman: true, charter: undefined };
    expect(() => admitExternalOperation(input)).toThrow();
    const first = vi.mocked(createApprovalRequest).mock.calls[0]![1].correlationId;
    expect(() =>
      admitExternalOperation({
        ...input,
        authority: { ...input.authority, invocationId: 'inv-2' },
      })
    ).toThrow();
    expect(vi.mocked(createApprovalRequest).mock.calls[1]![1].correlationId).not.toBe(first);
  });

  it('never reuses approvals for an absent or blank invocation identity', () => {
    for (const invocationId of ['', '   ', undefined]) {
      const input = operation();
      input.authority = {
        ...input.authority!,
        hasHuman: true,
        charter: undefined,
        invocationId: invocationId as string,
      };
      expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_IDENTITY_REQUIRED');
    }
    expect(createApprovalRequest).not.toHaveBeenCalled();
    expect(() => admitExternalOperation(operation({ authority: undefined }))).toThrow();
    const first = vi.mocked(auditChain.record).mock.calls.at(-1)![0];
    expect(() => admitExternalOperation(operation({ authority: undefined }))).toThrow();
    const second = vi.mocked(auditChain.record).mock.calls.at(-1)![0];
    expect(second.metadata?.correlationId).not.toBe(first.metadata?.correlationId);
  });

  it('presents trusted review context and scoped references without the raw effect', () => {
    const input = operation();
    input.authority = {
      ...input.authority!,
      hasHuman: true,
      charter: undefined,
      review: {
        summary: 'Create the agreed follow-up issue in acme operations',
        artifactRefs: ['active/missions/acme/evidence/review.md'],
      },
    };
    expect(() => admitExternalOperation(input)).toThrow();
    const request = vi.mocked(createApprovalRequest).mock.calls[0]![1];
    expect(request.draft.details).toContain(input.authority.review!.summary);
    expect(JSON.stringify(request.draft)).toContain('active/missions/acme/evidence/review.md');
    expect(JSON.stringify(request)).not.toContain('sensitive-payload');
  });

  it('records only hashed evidence and does not throw after telemetry failure', () => {
    const input = operation({ operationId: 'vcs:github:read', requiresApproval: false });
    admitExternalOperation(input);
    recordExternalOperationOutcome(input, 'unknown');
    expect(auditChain.record).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          outcome: 'unknown',
          effect_hash: computeApprovalPayloadHash(operation().effect),
        }),
      })
    );
    expect(JSON.stringify(vi.mocked(auditChain.record).mock.calls)).not.toContain(
      'sensitive-payload'
    );
    admitExternalOperation(input);
    vi.mocked(auditChain.record).mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    expect(() => recordExternalOperationOutcome(input, 'succeeded')).not.toThrow();
  });

  it('records charter feedback only from an actual accepted admission, once', () => {
    const accepted = {
      ...acceptedFixture,
      charter_id: 'chr-acme-proof',
      scope: charter.scope,
    } as Charter;
    const input = operation();
    recordExternalOperationOutcome(input, 'failed');
    expect(recordCharterExecutionOutcome).not.toHaveBeenCalled();
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      message: 'allowed',
      acceptedCharter: accepted,
    });
    admitExternalOperation(input);
    input.effect.body = 'mutated after admission';
    recordExternalOperationOutcome(input, 'unknown');
    expect(recordCharterExecutionOutcome).toHaveBeenCalledWith(
      accepted,
      expect.objectContaining({
        outcome: 'unknown',
        operation_id: input.operationId,
        effect_hash: computeApprovalPayloadHash({
          recipient: 'ops',
          body: 'sensitive-payload',
        }),
      }),
      undefined
    );
    recordExternalOperationOutcome(input, 'succeeded');
    expect(recordCharterExecutionOutcome).toHaveBeenCalledTimes(1);
  });

  it('does not throw when scoped feedback storage fails after execution', () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      message: 'allowed',
      acceptedCharter: { ...acceptedFixture, charter_id: 'chr-1' } as Charter,
    });
    const input = operation();
    admitExternalOperation(input);
    vi.mocked(recordCharterExecutionOutcome).mockImplementationOnce(() => {
      throw new Error('ledger unavailable');
    });
    expect(() => recordExternalOperationOutcome(input, 'succeeded')).not.toThrow();
  });

  it('inherits trusted async authority with nested and concurrent isolation', async () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    const seen: string[] = [];
    const run = (id: string) =>
      withExternalOperationAuthority(
        (facts) => {
          seen.push(`${id}:${facts.operationId}`);
          return { ...operation().authority!, agentId: id, invocationId: id };
        },
        async () => {
          await Promise.resolve();
          const input = operation({ authority: undefined });
          expect(admitExternalOperation(input).allowed).toBe(true);
          await withExternalOperationAuthority(
            () => ({ ...operation().authority!, agentId: 'nested' }),
            async () => {
              await Promise.resolve();
              const inner = operation({ authority: undefined });
              admitExternalOperation(inner);
              recordExternalOperationOutcome(inner, 'succeeded');
            }
          );
          recordExternalOperationOutcome(input, 'succeeded');
        }
      );
    await Promise.all([run('one'), run('two')]);
    expect(seen).toEqual(
      expect.arrayContaining(['one:service:preset:create_issue', 'two:service:preset:create_issue'])
    );
    const outcomes = vi
      .mocked(auditChain.record)
      .mock.calls.map((c) => c[0])
      .filter((e) => e.action === 'external_operation_outcome');
    expect(outcomes.map((e) => e.agentId).sort()).toEqual(['nested', 'nested', 'one', 'two']);
    expect(() => admitExternalOperation(operation({ authority: undefined }))).toThrow();
  });

  it('ignores forged authority in effect JSON and emits no outcome for blocked operations', () => {
    const input = operation({
      authority: undefined,
      effect: { authority: operation().authority, externalAuthority: operation().authority },
    });
    expect(() => admitExternalOperation(input)).toThrow();
    vi.mocked(auditChain.record).mockClear();
    recordExternalOperationOutcome(input, 'succeeded');
    expect(auditChain.record).not.toHaveBeenCalled();
    expect(recordCharterExecutionOutcome).not.toHaveBeenCalled();
  });

  it('rejects resolver authority outside the active envelope', () => {
    vi.mocked(currentScopeEnvelope).mockReturnValue({
      identity: { tenant_slug: 'other' },
    } as never);
    expect(() =>
      withExternalOperationAuthority(
        () => operation().authority,
        () => admitExternalOperation(operation({ authority: undefined }))
      )
    ).toThrow('EXTERNAL_SCOPE_MISMATCH');
    expect(runCharterGate).not.toHaveBeenCalled();
  });

  it('rejects a cross-tenant read with only a boundary tenant binding', () => {
    vi.mocked(currentScopeEnvelope).mockReturnValue({
      identity: { tenant_slug: 'other' },
      policy: { external_egress: 'allow' },
    } as never);
    const execute = vi.fn();
    expect(() =>
      runExternalOperationSync(
        operation({
          operationId: 'vcs:github:read',
          tenantSlug: 'acme',
          authority: undefined,
          requiresApproval: false,
        }),
        execute,
        () => 'succeeded'
      )
    ).toThrow('EXTERNAL_SCOPE_MISMATCH');
    expect(execute).not.toHaveBeenCalled();
    expect(createApprovalRequest).not.toHaveBeenCalled();
  });

  it('rechecks the active tenant immediately before committing an admitted read', () => {
    const input = operation({
      operationId: 'vcs:github:read',
      tenantSlug: 'acme',
      authority: undefined,
      requiresApproval: false,
    });
    expect(admitExternalOperation(input).allowed).toBe(true);
    vi.mocked(currentScopeEnvelope).mockReturnValue({
      identity: { tenant_slug: 'other' },
      policy: { external_egress: 'allow' },
    } as never);
    expect(() => assertExternalOperationCommit(input)).toThrow('EXTERNAL_SCOPE_MISMATCH');
  });

  it('stops registry mutations classified as reads before any execution or approval request', () => {
    const execute = vi.fn();
    expect(() =>
      runExternalOperationSync(
        operation({ operationId: 'vcs:pr_create', requiresApproval: false }),
        execute,
        () => 'succeeded'
      )
    ).toThrow('EXTERNAL_APPROVAL_CLASSIFICATION_MISMATCH');
    expect(execute).not.toHaveBeenCalled();
    expect(createApprovalRequest).not.toHaveBeenCalled();
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });

  it('fails closed before execution if durable reservation or start evidence fails', () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      message: 'allow',
      acceptedCharter: { ...acceptedFixture, charter_id: 'chr-1' } as Charter,
    });
    const input = operation();
    vi.mocked(reserveExternalOperation).mockImplementationOnce(() => {
      throw new Error('EXTERNAL_EXECUTION_ALREADY_RESERVED');
    });
    expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_EXECUTION_ALREADY_RESERVED');
    expect(recordCharterExecutionStarted).not.toHaveBeenCalled();
    vi.mocked(recordCharterExecutionStarted).mockImplementationOnce(() => {
      throw new Error('ledger unavailable');
    });
    expect(() => admitExternalOperation(input)).toThrow('EXTERNAL_START_EVIDENCE_UNAVAILABLE');
    vi.mocked(auditChain.record).mockClear();
    recordExternalOperationOutcome(input, 'succeeded');
    expect(auditChain.record).not.toHaveBeenCalled();
  });

  it('checks boundary tenant before evaluating or consuming a charter', () => {
    expect(() => admitExternalOperation(operation({ tenantSlug: 'other' }))).toThrow(
      'EXTERNAL_SCOPE_MISMATCH'
    );
    expect(runCharterGate).not.toHaveBeenCalled();
    expect(reserveExternalOperation).not.toHaveBeenCalled();
  });

  it.each([
    'charter_stop',
    'scope',
    'identity',
    'reservation',
    'start_evidence',
    'charter_storage',
  ])(
    'reports %s as terminal governance even when an SDK converts the error to a failure',
    (kind) => {
      vi.mocked(runCharterGate).mockReturnValue({
        kind: 'allow',
        message: 'allow',
        acceptedCharter: { ...acceptedFixture, charter_id: 'chr-1' } as Charter,
      });
      const input = operation();
      if (kind === 'charter_stop') {
        vi.mocked(findActiveCharter).mockReturnValue({
          appetite: { tripwires: ['stopped'] },
        } as Charter);
        vi.mocked(loadCharterUsage).mockReturnValue({
          spent_today: 0,
          spent_this_month: 0,
          tripwires_hit: ['stopped'],
        });
      }
      if (kind === 'scope') input.tenantSlug = 'other';
      if (kind === 'identity') input.authority = { ...input.authority!, invocationId: '' };
      if (kind === 'reservation')
        vi.mocked(reserveExternalOperation).mockImplementationOnce(() => {
          throw new Error('EXTERNAL_EXECUTION_ALREADY_RESERVED');
        });
      if (kind === 'start_evidence')
        vi.mocked(recordCharterExecutionStarted).mockImplementationOnce(() => {
          throw new Error('storage');
        });
      if (kind === 'charter_storage')
        vi.mocked(findActiveCharter).mockImplementationOnce(() => {
          throw new Error('storage');
        });
      const observer = vi.fn();
      const converted = withExternalOperationApprovalObserver(observer, () => {
        try {
          admitExternalOperation(input);
          return { status: 'success' };
        } catch (error) {
          expect(error).toMatchObject({ adfControlFlow: 'preflight' });
          return { status: 'failure', error: String(error) };
        }
      });
      expect(converted.status).toBe('failure');
      expect(observer).toHaveBeenCalledWith(
        expect.objectContaining({
          approval: expect.objectContaining({
            allowed: false,
            status: 'pending',
            message: expect.any(String),
          }),
          channel: 'external-operation',
          correlationId: expect.stringContaining('external:'),
        })
      );
      expect(observer.mock.calls[0]![0].approval.requestId).toBeUndefined();
      expect(recordCharterExecutionOutcome).not.toHaveBeenCalled();
    }
  );

  it('stops repair of attempted mutations even when an SDK absorbs the error', async () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    const observer = vi.fn();
    const transport = vi.fn(async () => {
      throw new Error('connection lost');
    });
    await withExternalOperationApprovalObserver(observer, async () => {
      await expect(
        runExternalOperation(operation(), transport, () => 'succeeded')
      ).rejects.toMatchObject({
        adfControlFlow: 'preflight',
        message: expect.stringContaining('EXTERNAL_RESULT_UNVERIFIED'),
      });
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(observer).toHaveBeenCalledWith(
      expect.objectContaining({
        approval: expect.objectContaining({
          allowed: false,
          message: expect.stringContaining('EXTERNAL_RESULT_UNVERIFIED'),
        }),
      })
    );
    expect(observer.mock.calls[0]![0].approval.requestId).toBeUndefined();
  });

  it.each(['failed', 'unknown'] as const)(
    'propagates %s mutation receipts to the outer verification stop',
    async (outcome) => {
      vi.mocked(runCharterGate).mockReturnValue({
        kind: 'allow',
        acceptedCharter: acceptedFixture,
        message: 'allow',
      });
      const observer = vi.fn();
      const result = await withExternalOperationApprovalObserver(observer, () =>
        runExternalOperation(
          operation(),
          async () => ({ partial: true }),
          () => outcome
        )
      );
      expect(result).toEqual({ partial: true });
      expect(observer).toHaveBeenCalledTimes(1);
      expect(observer.mock.calls[0]![0].approval.requestId).toBeUndefined();
      expect(observer.mock.calls[0]![0].executionUnverified).toBe(true);
    }
  );

  it('allows read errors to remain repairable without an external mutation stop', async () => {
    const observer = vi.fn();
    const failure = new Error('read failed');
    await withExternalOperationApprovalObserver(observer, () =>
      expect(
        runExternalOperation(
          operation({ operationId: 'vcs:github:read', requiresApproval: false }),
          async () => {
            throw failure;
          },
          () => 'unknown'
        )
      ).rejects.toBe(failure)
    );
    expect(observer).not.toHaveBeenCalled();
  });

  it('records a failed observation-only read as failed without a verification stop', async () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    const observer = vi.fn();
    const failure = new Error('[APPROVAL_QUEUE_LOGIN] login.confirm failed');
    await withExternalOperationApprovalObserver(observer, () =>
      expect(
        runExternalOperation(
          operation({ operationId: 'browser:approval_queue_inspect', observationOnly: true }),
          async () => {
            throw failure;
          },
          () => 'succeeded'
        )
      ).rejects.toBe(failure)
    );
    expect(observer).not.toHaveBeenCalled();
    expect(recordCharterExecutionOutcome).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ outcome: 'failed' }),
      undefined
    );
  });

  it('ignores observationOnly on an operation that is not a registry read', async () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    const observer = vi.fn();
    await withExternalOperationApprovalObserver(observer, () =>
      expect(
        runExternalOperation(
          operation({ observationOnly: true }),
          async () => {
            throw new Error('connection lost');
          },
          () => 'succeeded'
        )
      ).rejects.toThrow('EXTERNAL_RESULT_UNVERIFIED')
    );
    expect(observer).toHaveBeenCalledOnce();
  });

  it('allows only one delayed execution for an invocation including after unknown outcome', async () => {
    vi.mocked(runCharterGate).mockReturnValue({
      kind: 'allow',
      acceptedCharter: acceptedFixture,
      message: 'allow',
    });
    const reservations = new Set<string>();
    vi.mocked(reserveExternalOperation).mockImplementation((input) => {
      const key = `${input.tenantSlug}:${input.operationId}:${input.invocationId}`;
      if (reservations.has(key)) throw new Error('EXTERNAL_EXECUTION_ALREADY_RESERVED');
      reservations.add(key);
    });
    let release!: (value: string) => void;
    const effect = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        })
    );
    const first = runExternalOperation(operation(), effect, () => 'unknown');
    await expect(runExternalOperation(operation(), effect, () => 'succeeded')).rejects.toThrow(
      'EXTERNAL_EXECUTION_ALREADY_RESERVED'
    );
    expect(effect).toHaveBeenCalledTimes(1);
    release('ambiguous');
    await first;
    await expect(runExternalOperation(operation(), effect, () => 'succeeded')).rejects.toThrow(
      'EXTERNAL_EXECUTION_ALREADY_RESERVED'
    );
    expect(effect).toHaveBeenCalledTimes(1);
  });
});
