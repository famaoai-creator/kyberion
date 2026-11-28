import path from 'node:path';
import AjvModule from 'ajv';
import * as addFormatsModule from 'ajv-formats';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pathResolver } from '../path-resolver.js';
import { compileSchemaFromPath } from '../schema-loader.js';

// Mock dependencies before importing the module under test
vi.mock('./approval-policy.js', () => ({
  resolveApprovalPolicy: vi.fn(),
}));

vi.mock('../organization/decision-rights.js', () => ({
  resolveDecisionRightsMatrix: vi.fn(),
  evaluateDecisionRights: vi.fn(),
}));

vi.mock('./approval-store.js', async (importOriginal) => ({
  isApprovalRequestExpired: (await importOriginal<typeof import('./approval-store.js')>())
    .isApprovalRequestExpired,
  expireApprovalRequest: vi.fn(),
  createApprovalRequest: vi.fn(),
  listApprovalRequests: vi.fn(),
  lookupSessionApprovalCache: vi.fn(() => null),
  recordSessionCacheAutoApproval: vi.fn(),
  // Separation of duties is covered by approval-separation-of-duties.test.ts.
  // The SoD-on paths run against the real store in approval-separation-of-duties.test.ts.
  assertApprovalUsable: vi.fn(),
  evaluateApprovalUsability: vi.fn(() => null),
  isSeparationOfDutiesEnabled: vi.fn(() => false),
  loadApprovalRequest: vi.fn(),
  resolveSessionCacheSeed: vi.fn(() => ({ status: 'missing' })),
  computeApprovalPayloadHash: (payload: Record<string, unknown> | undefined) =>
    JSON.stringify(payload || {}),
}));

vi.mock('./audit-chain.js', () => ({
  auditChain: { record: vi.fn() },
}));

import { enforceApprovalGate, MAX_APPROVAL_TTL_MS } from './approval-gate.js';
import { resolveApprovalPolicy } from './approval-policy.js';
import {
  evaluateDecisionRights,
  resolveDecisionRightsMatrix,
} from '../organization/decision-rights.js';
import type { DecisionRightsMatrix } from '../organization/decision-rights.js';
import {
  createApprovalRequest,
  expireApprovalRequest,
  listApprovalRequests,
  lookupSessionApprovalCache,
  recordSessionCacheAutoApproval,
  type ApprovalRequestRecord,
} from './approval-store.js';
import { auditChain } from './audit-chain.js';

const mockResolvePolicy = vi.mocked(resolveApprovalPolicy);
const mockResolveDecisionRightsMatrix = vi.mocked(resolveDecisionRightsMatrix);
const mockEvaluateDecisionRights = vi.mocked(evaluateDecisionRights);
const mockListRequests = vi.mocked(listApprovalRequests);
const mockCreateRequest = vi.mocked(createApprovalRequest);
const mockExpireRequest = vi.mocked(expireApprovalRequest);
const mockLookupSessionCache = vi.mocked(lookupSessionApprovalCache);
const mockRecordSessionCacheAutoApproval = vi.mocked(recordSessionCacheAutoApproval);
const mockAuditRecord = vi.mocked(auditChain.record);
type WithDefault<T> = T & { default?: T };
const Ajv = (AjvModule as WithDefault<typeof AjvModule>).default ?? AjvModule;
const addFormats =
  (addFormatsModule as WithDefault<typeof addFormatsModule>).default ?? addFormatsModule;

const baseParams = {
  operationId: 'secret:set',
  agentId: 'agent-1',
  correlationId: 'corr-123',
  channel: 'terminal',
};

describe('enforceApprovalGate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('allows immediately when no approval is required', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: false,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);

    const result = enforceApprovalGate(baseParams);

    expect(result.allowed).toBe(true);
    expect(result.status).toBe('not_required');
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'approval_gate',
        result: 'allowed',
      })
    );
  });

  it('does not create a human approval request at an explicitly non-interactive boundary', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);

    const result = enforceApprovalGate({ ...baseParams, hasHuman: false });

    expect(result).toMatchObject({
      allowed: false,
      status: 'pending',
      message: expect.stringContaining('[HUMAN_REQUIRED]'),
    });
    expect(mockCreateRequest).not.toHaveBeenCalled();
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        result: 'denied',
        reason: expect.stringContaining('no interactive'),
      })
    );
  });

  it('enqueues an explicitly requested human decision without claiming human presence', () => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({
      id: 'req-headless',
      status: 'pending',
    } as ApprovalRequestRecord);
    const requestScope = { tier: 'confidential' as const, tenant_slug: 'acme' };
    const result = enforceApprovalGate({
      ...baseParams,
      hasHuman: false,
      enqueueRequest: true,
      requestScope,
    });
    expect(result).toMatchObject({ allowed: false, status: 'pending', requestStatus: 'created' });
    // The correlation lookup probes only the request scope's tenant partition.
    expect(mockListRequests).toHaveBeenCalledWith({
      storageChannels: ['terminal'],
      scope: requestScope,
    });
    expect(mockCreateRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        scope: requestScope,
        accountability: expect.objectContaining({ finalDecision: 'human_only' }),
      })
    );
  });

  it('a notify-tier intent takes the veto path even when the caller asserts requireApproval', () => {
    // requireApproval means "a governed request must exist" — a veto-window
    // request satisfies it. Only human-required floors (charter outside
    // envelope, decision-rights escalation) block this path.
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
      matchedRuleId: 'vcs-publish',
      profileTier: 'notify',
      profileId: 'hotl_default',
      profileVetoWindowMinutes: 120,
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({
      id: 'req-veto',
      status: 'pending',
    } as ApprovalRequestRecord);

    const result = enforceApprovalGate({ ...baseParams, requireApproval: true });

    expect(result).toMatchObject({
      allowed: false,
      status: 'pending',
      requestStatus: 'veto_window',
    });
    expect(mockCreateRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        veto: expect.objectContaining({
          payloadHash: expect.any(String),
          effectBinding: 'secret:set',
        }),
      })
    );
  });

  it('requireApproval still blocks a request-less auto verdict', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: false,
      missingRequirements: [],
      matchedRuleId: 'vcs-publish',
      profileTier: 'auto',
      profileId: 'custom_auto',
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({
      id: 'req-forced',
      status: 'pending',
    } as ApprovalRequestRecord);

    const result = enforceApprovalGate({ ...baseParams, requireApproval: true });

    expect(result).toMatchObject({ allowed: false, status: 'pending', requestStatus: 'created' });
    expect(mockCreateRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountability: expect.objectContaining({ finalDecision: 'human_only' }),
      })
    );
  });

  it('a decision-rights escalation still forces a human gate under a notify tier', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
      matchedRuleId: 'vcs-publish',
      profileTier: 'notify',
      profileId: 'hotl_default',
      profileVetoWindowMinutes: 120,
    });
    mockResolveDecisionRightsMatrix.mockReturnValue({} as DecisionRightsMatrix);
    mockEvaluateDecisionRights.mockReturnValue({
      decisionType: 'public_announcement',
      requiresEscalation: true,
      escalationReason: 'external publication',
    } as unknown as ReturnType<typeof evaluateDecisionRights>);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({
      id: 'req-escalated',
      status: 'pending',
    } as ApprovalRequestRecord);

    const result = enforceApprovalGate({ ...baseParams, requireApproval: true });

    expect(result.requestStatus).toBe('created');
    expect(mockCreateRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        accountability: expect.objectContaining({ finalDecision: 'human_only' }),
      })
    );
  });

  it('an approved veto record satisfies requireApproval through veto.* binding', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
      matchedRuleId: 'vcs-publish',
      profileTier: 'notify',
      profileId: 'hotl_default',
      profileVetoWindowMinutes: 120,
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-veto-approved',
        status: 'approved',
        channel: 'external-operation',
        correlationId: 'corr-123',
        requestedBy: 'agent-1',
        requestedAt: '2026-11-28T00:00:00Z',
        decidedBy: 'policy:veto-window',
        decidedAt: '2026-11-28T02:00:00Z',
        veto: {
          payloadHash: JSON.stringify({ head: 'feature' }),
          effectBinding: 'secret:set',
        },
      } as unknown as ApprovalRequestRecord,
    ]);

    const result = enforceApprovalGate({
      ...baseParams,
      requireApproval: true,
      payload: { head: 'feature' },
    });

    expect(result).toMatchObject({
      allowed: true,
      status: 'approved',
      requestId: 'req-veto-approved',
    });
    expect(mockCreateRequest).not.toHaveBeenCalled();
  });

  it('an approved veto bound to a different payload does not satisfy requireApproval', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
      matchedRuleId: 'vcs-publish',
      profileTier: 'notify',
      profileId: 'hotl_default',
      profileVetoWindowMinutes: 120,
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-veto-other',
        status: 'approved',
        channel: 'external-operation',
        correlationId: 'corr-123',
        requestedBy: 'agent-1',
        requestedAt: '2026-11-28T00:00:00Z',
        veto: {
          payloadHash: JSON.stringify({ head: 'other-branch' }),
          effectBinding: 'secret:set',
        },
      } as unknown as ApprovalRequestRecord,
    ]);
    mockCreateRequest.mockReturnValue({
      id: 'req-fresh',
      status: 'pending',
    } as ApprovalRequestRecord);

    enforceApprovalGate({ ...baseParams, requireApproval: true, payload: { head: 'feature' } });

    // vetoBindingCovers excluded the record at selection → a fresh bounded
    // request is opened for this payload instead of consuming the approval.
    expect(mockCreateRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ veto: expect.objectContaining({}) })
    );
  });

  it('allows when an existing approved request matches correlationId', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-1',
        correlationId: 'corr-123',
        status: 'approved',
        decidedBy: 'admin',
        decidedAt: '2026-04-14T00:00:00Z',
      } as any,
    ]);

    const result = enforceApprovalGate(baseParams);

    expect(result.allowed).toBe(true);
    expect(result.status).toBe('approved');
    expect(result.requestId).toBe('req-1');
  });

  it('allows when an approved request has a future expiresAt', () => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-1',
        correlationId: 'corr-123',
        status: 'approved',
        decidedBy: 'admin',
        decidedAt: '2026-04-14T00:00:00Z',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      } as any,
    ]);

    const result = enforceApprovalGate(baseParams);
    expect(result.allowed).toBe(true);
    expect(result.status).toBe('approved');
  });

  it('blocks reuse of an approved request whose expiresAt has passed (CR-4)', () => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-1',
        correlationId: 'corr-123',
        status: 'approved',
        decidedBy: 'admin',
        decidedAt: '2026-04-14T00:00:00Z',
        expiresAt: new Date(Date.now() - 60_000).toISOString(), // 1 min ago
      } as any,
    ]);

    const result = enforceApprovalGate(baseParams);
    expect(result.allowed).toBe(false);
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({ result: 'denied', reason: 'Existing request is expired' })
    );
  });

  it('re-requests instead of blocking forever on a swept expired request', () => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-old',
        correlationId: 'corr-123',
        status: 'expired',
      } as unknown as ApprovalRequestRecord,
    ]);
    mockCreateRequest.mockReturnValue({
      id: 'req-new',
      status: 'pending',
    } as unknown as ApprovalRequestRecord);

    const result = enforceApprovalGate(baseParams);

    expect(result.allowed).toBe(false);
    expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    expect(result.requestId).toBe('req-new');
  });

  it('treats an approved request with a malformed expiresAt as expired (fail closed)', () => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-1',
        correlationId: 'corr-123',
        status: 'approved',
        decidedBy: 'admin',
        expiresAt: 'not-a-date',
      } as unknown as ApprovalRequestRecord,
    ]);
    const result = enforceApprovalGate(baseParams);
    expect(result.allowed).toBe(false);
    expect(result.message).toMatch(/expired/);
  });

  describe('renewable requests (expiresAt)', () => {
    const past = () => new Date(Date.now() - 60_000).toISOString();
    const future = () => new Date(Date.now() + 60_000).toISOString();
    const asRecord = (record: Partial<ApprovalRequestRecord>) => record as ApprovalRequestRecord;
    const requireApproval = () => {
      mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
      mockResolveDecisionRightsMatrix.mockReturnValue(null);
      mockEvaluateDecisionRights.mockReturnValue(null);
      mockCreateRequest.mockReturnValue(asRecord({ id: 'req-fresh' }));
    };

    it('reports a still-binding rejected request as requestStatus rejected', () => {
      requireApproval();
      mockListRequests.mockReturnValue([
        asRecord({
          id: 'req-old',
          correlationId: 'corr-123',
          status: 'rejected',
          expiresAt: future(),
        }),
      ]);
      const result = enforceApprovalGate({ ...baseParams, expiresAt: future() });
      expect(result).toMatchObject({
        allowed: false,
        requestId: 'req-old',
        requestStatus: 'rejected',
      });
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it('opens a fresh request once a rejected request has lapsed', () => {
      requireApproval();
      mockListRequests.mockReturnValue([
        asRecord({
          id: 'req-old',
          correlationId: 'corr-123',
          status: 'rejected',
          expiresAt: past(),
        }),
      ]);
      const expiresAt = future();
      const result = enforceApprovalGate({ ...baseParams, expiresAt });
      expect(result).toMatchObject({
        allowed: false,
        requestId: 'req-fresh',
        requestStatus: 'created',
      });
      expect(mockCreateRequest).toHaveBeenCalledWith(
        'infrastructure_sentinel',
        expect.objectContaining({ correlationId: 'corr-123', expiresAt })
      );
    });

    it('opens a fresh request once an approval has lapsed, never reusing it', () => {
      requireApproval();
      mockListRequests.mockReturnValue([
        asRecord({
          id: 'req-old',
          correlationId: 'corr-123',
          status: 'approved',
          expiresAt: past(),
        }),
      ]);
      const result = enforceApprovalGate({ ...baseParams, expiresAt: future() });
      expect(result).toMatchObject({ allowed: false, requestId: 'req-fresh' });
    });

    it('keeps blocking on a rejection that has not lapsed', () => {
      requireApproval();
      mockListRequests.mockReturnValue([
        asRecord({
          id: 'req-old',
          correlationId: 'corr-123',
          status: 'rejected',
          expiresAt: future(),
        }),
      ]);
      const result = enforceApprovalGate({ ...baseParams, expiresAt: future() });
      expect(result).toMatchObject({ allowed: false, requestId: 'req-old' });
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it('refuses an unparsable or non-future expiry without creating a request', () => {
      requireApproval();
      mockListRequests.mockReturnValue([]);
      for (const expiresAt of ['not-a-date', past(), new Date().toISOString().replace('Z', 'X')]) {
        const result = enforceApprovalGate({ ...baseParams, expiresAt });
        expect(result, expiresAt).toMatchObject({ allowed: false });
        expect(result.message, expiresAt).toMatch(/APPROVAL_EXPIRY_INVALID/);
      }
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });

    it('clamps a far-future expiry to the max TTL measured on the real clock', () => {
      vi.useFakeTimers({ now: Date.parse('2026-09-26T00:00:00.000Z') });
      try {
        requireApproval();
        mockListRequests.mockReturnValue([]);
        enforceApprovalGate({ ...baseParams, expiresAt: '2099-01-01T00:00:00.000Z' });
        expect(mockCreateRequest).toHaveBeenCalledWith(
          'infrastructure_sentinel',
          expect.objectContaining({
            expiresAt: new Date(Date.now() + MAX_APPROVAL_TTL_MS).toISOString(),
          })
        );
        expect(MAX_APPROVAL_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
      } finally {
        vi.useRealTimers();
      }
    });

    it('persists the expiry of a lapsed pending request before opening a fresh one', () => {
      requireApproval();
      mockListRequests.mockReturnValue([
        asRecord({
          id: 'req-stale',
          channel: 'terminal',
          correlationId: 'corr-123',
          status: 'pending',
          expiresAt: past(),
        }),
        asRecord({
          id: 'req-bad',
          channel: 'terminal',
          correlationId: 'corr-123',
          status: 'pending',
          expiresAt: 'garbage',
        }),
      ]);
      const result = enforceApprovalGate({ ...baseParams, expiresAt: future() });
      expect(result).toMatchObject({ allowed: false, requestId: 'req-fresh' });
      expect(mockExpireRequest.mock.calls.map((call) => call[1].requestId)).toEqual([
        'req-stale',
        'req-bad',
      ]);
      expect(mockExpireRequest).toHaveBeenCalledWith('infrastructure_sentinel', {
        channel: 'terminal',
        storageChannel: 'terminal',
        requestId: 'req-stale',
      });
    });

    it('keeps the legacy binding for callers that do not opt in', () => {
      requireApproval();
      mockListRequests.mockReturnValue([
        asRecord({
          id: 'req-old',
          correlationId: 'corr-123',
          status: 'rejected',
          expiresAt: past(),
        }),
      ]);
      const result = enforceApprovalGate(baseParams);
      expect(result).toMatchObject({ allowed: false, requestId: 'req-old' });
      expect(mockCreateRequest).not.toHaveBeenCalled();
    });
  });

  it('blocks when an existing request is pending', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-2',
        correlationId: 'corr-123',
        status: 'pending',
      } as any,
    ]);

    const result = enforceApprovalGate(baseParams);

    expect(result.allowed).toBe(false);
    expect(result.status).toBe('pending');
    expect(result.requestId).toBe('req-2');
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'approval_gate',
        result: 'denied',
      })
    );
  });

  it('creates a new request and blocks when no matching request exists', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({
      id: 'req-new',
      status: 'pending',
    } as any);

    const result = enforceApprovalGate(baseParams);

    expect(result.allowed).toBe(false);
    expect(result.status).toBe('pending');
    expect(result.requestId).toBe('req-new');
    expect(result.requestStatus).toBe('created');
    expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    expect(mockCreateRequest).toHaveBeenCalledWith(
      'infrastructure_sentinel',
      expect.objectContaining({
        accountability: expect.objectContaining({
          finalDecision: 'human_only',
          min_assurance: 'A2',
          effectBinding: 'secret:set',
          payloadHash: expect.any(String),
        }),
      })
    );
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'New approval request created; awaiting decision',
      })
    );
  });

  it('HA-03: a dual-key request requires assurance A3', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      matchedRuleId: 'secret-policy',
      missingRequirements: ['dual_key_confirmation'],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({
      id: 'req-dual-key',
      status: 'pending',
    } as ApprovalRequestRecord);

    enforceApprovalGate(baseParams);

    expect(mockCreateRequest).toHaveBeenCalledWith(
      'infrastructure_sentinel',
      expect.objectContaining({
        accountability: expect.objectContaining({ min_assurance: 'A3' }),
      })
    );
  });

  it('does not reuse a human-only approval for a changed effect payload', () => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([
      {
        id: 'req-bound',
        correlationId: 'corr-123',
        status: 'approved',
        decidedBy: 'operator-1',
        accountability: {
          finalDecision: 'human_only',
          payloadHash: 'not-the-current-payload',
          effectBinding: 'secret:set',
        },
      } as any,
    ]);

    const result = enforceApprovalGate({ ...baseParams, payload: { secret: 'changed' } });

    expect(result.allowed).toBe(false);
    expect(result.message).toContain('effect_mismatch');
  });

  it('uses custom draft when provided', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({ id: 'req-custom' } as any);

    enforceApprovalGate({
      ...baseParams,
      draft: { title: 'Custom', summary: 'Custom summary', severity: 'high' },
    });

    expect(mockCreateRequest).toHaveBeenCalledWith(
      'infrastructure_sentinel',
      expect.objectContaining({
        draft: { title: 'Custom', summary: 'Custom summary', severity: 'high' },
      })
    );
  });

  it('builds a rich default draft from payload context', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);
    mockListRequests.mockReturnValue([]);
    mockCreateRequest.mockReturnValue({ id: 'req-rich' } as any);

    enforceApprovalGate({
      ...baseParams,
      payload: {
        artifacts: ['libs/core/workforce/work-coordination.ts'],
        rationale: 'Need approval before handoff.',
        acceptance_criteria: ['retain context'],
        expected_outputs: ['handoff packet'],
        consequences: ['review only'],
      },
    });

    expect(mockCreateRequest).toHaveBeenCalledWith(
      'infrastructure_sentinel',
      expect.objectContaining({
        draft: expect.objectContaining({
          title: 'Approval required: secret:set',
          summary: expect.stringContaining('Task: secret:set'),
          details: expect.stringContaining('Need approval before handoff.'),
        }),
      })
    );
  });

  it('always logs to audit chain', () => {
    mockResolvePolicy.mockReturnValue({
      requiresApproval: false,
      missingRequirements: [],
    });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue(null);

    enforceApprovalGate(baseParams);

    expect(mockAuditRecord).toHaveBeenCalledTimes(1);
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        operation: 'secret:set',
      })
    );
  });

  it('emits secret mutation approval requests that satisfy the schema', () => {
    const ajv = new Ajv({ allErrors: true });
    addFormats(ajv);
    const schemaPath = path.join(
      pathResolver.rootDir(),
      'knowledge/product/schemas/secret-mutation-approval.schema.json'
    );
    const validate = compileSchemaFromPath(ajv, schemaPath);
    const request = {
      request_id: 'req-schema-1',
      kind: 'secret_mutation',
      status: 'pending',
      created_at: '2026-04-26T00:00:00.000Z',
      requested_by: {
        surface: 'terminal',
        actor_id: 'agent-1',
        actor_role: 'ops',
      },
      target: {
        service_id: 'github',
        secret_key: 'token',
        mutation: 'rotate',
      },
      justification: {
        reason: 'Token rotation is due.',
      },
      risk: {
        level: 'high',
        restart_scope: 'service',
        requires_strong_auth: true,
      },
      workflow: {
        workflow_id: 'wf-schema-1',
        mode: 'all_required',
        required_roles: ['ops'],
        stages: [
          {
            stage_id: 'stage-1',
            required_roles: ['ops'],
          },
        ],
        approvals: [
          {
            role: 'ops',
            status: 'pending',
          },
        ],
      },
    };
    const valid = validate(request);
    expect(valid, JSON.stringify(validate.errors || [])).toBe(true);
  });

  it('allows operations that decision-rights mark as within threshold', () => {
    mockResolveDecisionRightsMatrix.mockReturnValue({
      version: '1.0.0',
      company_id: 'acme',
      tenant_slug: 'acme',
      source_kind: 'customer',
      source_path: 'customer/acme/decision-rights.json',
      decisions: [
        {
          decision_type: 'operational_spend',
          authorized_role: 'finance_controller',
          threshold: { metric: 'amount_jpy', value: 500000, unit: 'JPY' },
        },
      ],
    } satisfies DecisionRightsMatrix);
    mockEvaluateDecisionRights.mockReturnValue({
      decisionType: 'operational_spend',
      authorizedRole: 'finance_controller',
      thresholdMetric: 'amount_jpy',
      thresholdValue: 500000,
      requiresEscalation: false,
      escalationReason: null,
    });
    mockResolvePolicy.mockReturnValue({
      requiresApproval: true,
      missingRequirements: [],
    });

    const result = enforceApprovalGate({
      ...baseParams,
      callerRole: 'finance_controller',
      payload: {
        tenant_slug: 'acme',
        decision_type: 'operational_spend',
        amount_jpy: 250000,
      },
    });

    expect(result.allowed).toBe(true);
    expect(result.status).toBe('not_required');
    expect(mockAuditRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'Decision rights allow operational_spend',
      })
    );
  });

  it.each([
    {
      matchedRuleId: 'ordinary-policy',
      mandatoryApproval: true,
      missingRequirements: ['approval_confirmation'],
    },
    {
      matchedRuleId: 'injection-suspected-override',
      mandatoryApproval: true,
      missingRequirements: ['approval_confirmation'],
    },
    { matchedRuleId: 'secret-policy', missingRequirements: ['dual_key_confirmation'] },
    {
      matchedRuleId: 'fallback-dangerous-shell',
      missingRequirements: ['approval_confirmation'],
      charterEligible: false,
    },
  ])('decision rights cannot waive hardened policy $matchedRuleId', (policy) => {
    mockResolvePolicy.mockReturnValue({ requiresApproval: true, ...policy });
    mockResolveDecisionRightsMatrix.mockReturnValue(null);
    mockEvaluateDecisionRights.mockReturnValue({
      decisionType: 'operational_spend',
      authorizedRole: 'finance_controller',
      thresholdMetric: 'amount_jpy',
      thresholdValue: 500000,
      requiresEscalation: false,
      escalationReason: null,
    });
    mockListRequests.mockReturnValue([]);

    const result = enforceApprovalGate({ ...baseParams, hasHuman: false });

    expect(result.allowed).toBe(false);
    expect(result.message).toContain('[HUMAN_REQUIRED]');
    expect(mockLookupSessionCache).not.toHaveBeenCalled();
  });

  describe('session action cache (KC-03)', () => {
    const descriptor = { action: 'secret:set', targetClass: 'service:github' };
    const cacheEntry = {
      key: 'secret:set::service:github',
      action: 'secret:set',
      targetClass: 'service:github',
      grantedByRequestId: 'req-human',
      grantedBy: 'human:operator',
      grantedForAgent: 'agent-1',
      grantedAt: '2026-07-20T00:00:00Z',
      channel: 'terminal',
      storageChannel: 'terminal',
      payloadHash: '{}',
      effectBinding: 'secret:set',
    };

    beforeEach(() => {
      mockResolveDecisionRightsMatrix.mockReturnValue(null);
      mockEvaluateDecisionRights.mockReturnValue(null);
      mockListRequests.mockReturnValue([]);
    });

    it('auto-approves a repeat action without creating a pending request and audits it', () => {
      mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
      mockLookupSessionCache.mockReturnValueOnce(cacheEntry as any);

      const result = enforceApprovalGate({ ...baseParams, actionDescriptor: descriptor });

      expect(result.allowed).toBe(true);
      expect(result.status).toBe('approved');
      expect(result.requestId).toBe('req-human');
      expect(mockCreateRequest).not.toHaveBeenCalled();
      expect(mockLookupSessionCache).toHaveBeenCalledWith(
        descriptor,
        expect.any(Number),
        expect.objectContaining({
          agentId: 'agent-1',
          payloadHash: '{}',
          effectBinding: 'secret:set',
        })
      );
      expect(mockAuditRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          result: 'allowed',
          reason: 'auto_approved_via_session_cache',
          metadata: expect.objectContaining({
            approvalId: 'req-human',
            grantedBy: 'human:operator',
          }),
        })
      );
      expect(mockRecordSessionCacheAutoApproval).toHaveBeenCalledWith(
        'infrastructure_sentinel',
        expect.objectContaining({
          entry: cacheEntry,
          operationId: 'secret:set',
          correlationId: 'corr-123',
        })
      );
    });

    it('never short-circuits a deny verdict on an existing request', () => {
      mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
      mockLookupSessionCache.mockReturnValueOnce(cacheEntry as any);
      mockListRequests.mockReturnValue([
        { id: 'req-denied', correlationId: 'corr-123', status: 'rejected' } as any,
      ]);

      const result = enforceApprovalGate({ ...baseParams, actionDescriptor: descriptor });

      expect(result.allowed).toBe(false);
      expect(result.message).toContain('rejected');
      expect(mockRecordSessionCacheAutoApproval).not.toHaveBeenCalled();
      expect(mockAuditRecord).toHaveBeenCalledWith(expect.objectContaining({ result: 'denied' }));
    });

    it('bypasses the cache when the injection-suspected override fired', () => {
      mockResolvePolicy.mockReturnValue({
        requiresApproval: true,
        missingRequirements: ['approval_confirmation'],
        matchedRuleId: 'injection-suspected-override',
      });
      mockLookupSessionCache.mockReturnValueOnce(cacheEntry as any);
      mockCreateRequest.mockReturnValue({ id: 'req-hardened', status: 'pending' } as any);

      const result = enforceApprovalGate({ ...baseParams, actionDescriptor: descriptor });

      expect(result.allowed).toBe(false);
      expect(mockLookupSessionCache).not.toHaveBeenCalled();
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });

    it.each(['ordinary-policy', 'strict-posture-floor'])(
      'a session grant cannot waive strict posture with base rule %s',
      (matchedRuleId) => {
        mockResolvePolicy.mockReturnValue({
          requiresApproval: true,
          missingRequirements: ['approval_confirmation'],
          matchedRuleId,
          mandatoryApproval: true,
        });
        mockLookupSessionCache.mockReturnValueOnce(
          cacheEntry as NonNullable<ReturnType<typeof lookupSessionApprovalCache>>
        );
        mockCreateRequest.mockReturnValue({
          id: 'req-strict',
          status: 'pending',
        } as ApprovalRequestRecord);

        const result = enforceApprovalGate({ ...baseParams, actionDescriptor: descriptor });

        expect(result.allowed).toBe(false);
        expect(mockLookupSessionCache).not.toHaveBeenCalled();
        expect(mockCreateRequest).toHaveBeenCalledTimes(1);
      }
    );

    it('bypasses the cache when the policy requires dual-key confirmation', () => {
      mockResolvePolicy.mockReturnValue({
        requiresApproval: true,
        missingRequirements: ['dual_key_confirmation'],
        matchedRuleId: 'fallback-dangerous-secret',
      });
      mockLookupSessionCache.mockReturnValueOnce(cacheEntry as any);
      mockCreateRequest.mockReturnValue({ id: 'req-dualkey', status: 'pending' } as any);

      const result = enforceApprovalGate({ ...baseParams, actionDescriptor: descriptor });

      expect(result.allowed).toBe(false);
      expect(mockLookupSessionCache).not.toHaveBeenCalled();
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });

    it('ignores a descriptor whose action does not name this operation', () => {
      mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
      mockLookupSessionCache.mockReturnValueOnce(cacheEntry as any);
      mockCreateRequest.mockReturnValue({ id: 'req-mismatch', status: 'pending' } as any);

      const result = enforceApprovalGate({
        ...baseParams,
        actionDescriptor: { action: 'other:op', targetClass: 'service:github' },
      });

      expect(result.allowed).toBe(false);
      expect(mockLookupSessionCache).not.toHaveBeenCalled();
      expect(mockCreateRequest).toHaveBeenCalledTimes(1);
    });

    it('forwards the request source for source-scoped cancellation', () => {
      mockResolvePolicy.mockReturnValue({ requiresApproval: true, missingRequirements: [] });
      mockCreateRequest.mockReturnValue({ id: 'req-sourced', status: 'pending' } as any);

      enforceApprovalGate({ ...baseParams, source: { missionId: 'm1', taskId: 't1' } });

      expect(mockCreateRequest).toHaveBeenCalledWith(
        'infrastructure_sentinel',
        expect.objectContaining({ source: { missionId: 'm1', taskId: 't1' } })
      );
    });
  });
});
