/** Real-store proof-path coverage for veto-bound external operations (MSN-VCS-PUBLISH-TIER). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createApprovalRequest,
  decideApprovalRequest,
  loadApprovalRequest,
} from './approval-store.js';
import {
  approvalDeliveryCorrelationId,
  buildVetoWindow,
  recordApprovalDeliveryReceipt,
  tickVetoWindows,
} from './approval-veto-window.js';
import {
  captureExternalApprovalProof,
  verifyExternalOperationCommitProof,
} from './external-operation-proof.js';
import {
  computeApprovalPayloadHash,
  computeApprovalPresentedDigest,
} from './approval-presentation.js';
import { withExecutionContext } from '../authority.js';
import { approvalStoreRoots } from './approval-store-paths.js';
import { pathResolver } from '../path-resolver.js';
import { safeExistsSync, safeRmSync } from '../secure-io.js';

const CHANNEL = 'external-operation';
const OP = 'vcs:pr_create';
const MINUTE = 60_000;
const T0 = Date.parse('2026-11-28T00:00:00Z');
const PAYLOAD = { title: 'Add HOTL tiers', head: 'msn/hotl', base: 'main' };
const PAYLOAD_HASH = computeApprovalPayloadHash(PAYLOAD);

function createBoundVetoRequest(now = T0) {
  // requestedAt lands on the same fictional timeline as the deliveredAt
  // stamps — a stamp before the request existed is refused.
  viNow(now);
  const record = createApprovalRequest('mission_controller', {
    channel: 'terminal',
    storageChannel: CHANNEL,
    subject: `intent:${OP}`,
    threadTs: '',
    correlationId: `veto-proof-${now}`,
    requestedBy: 'agent:worker',
    draft: { title: 'Create PR', summary: 'Publish branch as a pull request' },
    veto: {
      ...buildVetoWindow({ windowMinutes: 60, now }),
      payloadHash: PAYLOAD_HASH,
      effectBinding: OP,
    },
  });
  vi.useRealTimers();
  return record;
}

function deliver(recordId: string, at: number) {
  const record = loadApprovalRequest(CHANNEL, recordId);
  recordApprovalDeliveryReceipt(
    { correlation_id: approvalDeliveryCorrelationId(record!) },
    new Date(at).toISOString()
  );
}

describe('external operation commit proof over veto-window requests', () => {
  afterEach(() => {
    withExecutionContext('mission_controller', () => {
      for (const root of Object.values(approvalStoreRoots())) {
        const dir = pathResolver.rootResolve(`${root}/${CHANNEL}`);
        if (safeExistsSync(dir)) safeRmSync(dir, { recursive: true, force: true });
      }
    });
    vi.useRealTimers();
  });

  it('refuses a still-counting window and accepts it once elapsed — before and after the tick decides', () => {
    const record = createBoundVetoRequest();
    deliver(record.id, T0 + 5 * MINUTE);

    // Counting window: not consumable yet.
    viNow(T0 + 30 * MINUTE);
    expect(() => captureExternalApprovalProof(record.id, OP, PAYLOAD_HASH)).toThrow(
      /EXTERNAL_APPROVAL_CHANGED/
    );

    // Elapsed but still pending: the gate evaluates, never decides — the proof
    // must accept the same evaluation.
    viNow(T0 + 70 * MINUTE);
    const proof = captureExternalApprovalProof(record.id, OP, PAYLOAD_HASH);
    expect(loadApprovalRequest(CHANNEL, record.id)?.status).toBe('pending');
    verifyExternalOperationCommitProof(proof);

    // A tick settling pending→approved mid-flight must not flip the proof hash.
    tickVetoWindows('mission_controller', { now: T0 + 70 * MINUTE, storageChannels: [CHANNEL] });
    expect(loadApprovalRequest(CHANNEL, record.id)?.status).toBe('approved');
    verifyExternalOperationCommitProof(proof);
  });

  it('accepts a veto decided approved and refuses a vetoed one', () => {
    const record = createBoundVetoRequest();
    deliver(record.id, T0 + 5 * MINUTE);
    viNow(T0 + 70 * MINUTE);
    tickVetoWindows('mission_controller', { now: T0 + 70 * MINUTE, storageChannels: [CHANNEL] });
    const proof = captureExternalApprovalProof(record.id, OP, PAYLOAD_HASH);
    verifyExternalOperationCommitProof(proof);

    const vetoed = createBoundVetoRequest(T0 + 1);
    decideApprovalRequest('mission_controller', {
      channel: 'terminal',
      storageChannel: CHANNEL,
      requestId: vetoed.id,
      decision: 'rejected',
      decidedBy: 'operator',
      decidedByType: 'human',
      authenticated: true,
    });
    expect(() => captureExternalApprovalProof(vetoed.id, OP, PAYLOAD_HASH)).toThrow(
      /EXTERNAL_APPROVAL_CHANGED/
    );
  });

  it('refuses at commit when a pending elapsed veto is rejected mid-flight', () => {
    const record = createBoundVetoRequest();
    deliver(record.id, T0 + 5 * MINUTE);
    viNow(T0 + 70 * MINUTE);
    const proof = captureExternalApprovalProof(record.id, OP, PAYLOAD_HASH);
    decideApprovalRequest('mission_controller', {
      channel: 'terminal',
      storageChannel: CHANNEL,
      requestId: record.id,
      decision: 'rejected',
      decidedBy: 'user:owner',
      decidedByType: 'human',
      authenticated: true,
      authMethod: 'surface_session',
    });
    expect(() => verifyExternalOperationCommitProof(proof)).toThrow(/EXTERNAL_APPROVAL_CHANGED/);
  });

  it('refuses a veto bound to a different payload or operation', () => {
    const record = createBoundVetoRequest();
    deliver(record.id, T0 + 5 * MINUTE);
    viNow(T0 + 70 * MINUTE);
    expect(() =>
      captureExternalApprovalProof(record.id, OP, computeApprovalPayloadHash({ other: 1 }))
    ).toThrow(/EXTERNAL_APPROVAL_CHANGED/);
    expect(() => captureExternalApprovalProof(record.id, 'vcs:pr_merge', PAYLOAD_HASH)).toThrow(
      /EXTERNAL_APPROVAL_CHANGED/
    );
  });

  it('keeps accepting ordinary human_only approvals (regression)', () => {
    const record = createApprovalRequest('mission_controller', {
      channel: 'terminal',
      storageChannel: CHANNEL,
      subject: `intent:${OP}`,
      threadTs: '',
      correlationId: 'human-proof',
      requestedBy: 'agent:worker',
      draft: { title: 'Create PR', summary: 'Publish branch as a pull request' },
      accountability: {
        finalDecision: 'human_only',
        payloadHash: PAYLOAD_HASH,
        effectBinding: OP,
      },
    });
    decideApprovalRequest('mission_controller', {
      channel: 'terminal',
      storageChannel: CHANNEL,
      requestId: record.id,
      decision: 'approved',
      decidedBy: 'user:owner',
      decidedByType: 'human',
      authenticated: true,
      authMethod: 'surface_session',
      presentedDigest: computeApprovalPresentedDigest(loadApprovalRequest(CHANNEL, record.id)!),
    });
    const proof = captureExternalApprovalProof(record.id, OP, PAYLOAD_HASH);
    verifyExternalOperationCommitProof(proof);
  });
});

/** The veto clock reads Date.now(); pin it per case. */
function viNow(ms: number) {
  vi.useFakeTimers();
  vi.setSystemTime(ms);
}
