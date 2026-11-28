/** Read-only commit-time revalidation. Admission never creates a standing grant. */
import { loadApprovalRequest, isApprovalRequestExpired } from './approval-store-reader.js';
import { evaluateApprovalUsability } from './approval-separation-of-duties.js';
import { evaluateVetoWindow } from './approval-veto.js';
import { isOperationsHalted } from './operations-halt.js';
import { computeApprovalPayloadHash } from './approval-presentation.js';
import { findActiveCharter, loadCharterUsage } from './accountability-charter-registry.js';
import type { ApprovalGateCharterInput } from './approval-gate-charter.js';
import type { Charter } from './accountability-charter.js';
import type { ApprovalRequestRecord } from './approval-store.js';

export type ExternalOperationCommitProof =
  | {
      kind: 'approval';
      requestId: string;
      operationId: string;
      payloadHash: string;
      recordHash: string;
    }
  | { kind: 'charter'; charter: Charter; input: ApprovalGateCharterInput };

/** Request ID for the exact human decision verified by this proof. */
export function externalApprovalRequestId(
  proof?: ExternalOperationCommitProof
): string | undefined {
  return proof?.kind === 'approval' ? proof.requestId : undefined;
}

function currentApproval(requestId: string, operationId: string, payloadHash: string) {
  const record = loadApprovalRequest('external-operation', requestId);
  if (!record || isApprovalRequestExpired(record) || evaluateApprovalUsability(record))
    throw new Error(
      '[EXTERNAL_APPROVAL_CHANGED] Exact approval is absent, expired, revoked or changed'
    );
  // A veto record binds through veto.* — veto + human_only accountability is a
  // policy violation, so accountability is absent on every veto request.
  const bound = record.veto
    ? record.veto.payloadHash === payloadHash &&
      (record.veto.effectBinding === undefined || record.veto.effectBinding === operationId)
    : record.accountability?.finalDecision === 'human_only' &&
      record.accountability.payloadHash === payloadHash &&
      record.accountability.effectBinding === operationId;
  const settled =
    record.status === 'approved' &&
    (record.veto !== undefined || record.accountability?.finalDecision === 'human_only');
  // The gate evaluates, never decides: a pending veto whose window elapsed is
  // approved-equivalent until tickVetoWindows or a human settles the record —
  // except while operations are halted, where silent consent stays frozen.
  const vetoElapsed =
    record.status === 'pending' &&
    record.veto !== undefined &&
    evaluateVetoWindow(record.veto) === 'elapsed' &&
    !isOperationsHalted();
  if (!bound || (!settled && !vetoElapsed))
    throw new Error(
      '[EXTERNAL_APPROVAL_CHANGED] Exact approval is absent, expired, revoked or changed'
    );
  return record;
}

/** Whole-record hash minus fields written by decisions and veto delivery —
 * a pending→approved settle between admit and commit must not flip the proof,
 * while scope/revocation/binding mutations still do. */
const VOLATILE_RECORD_FIELDS = [
  'status',
  'decidedAt',
  'decidedBy',
  'decidedByDisplayName',
  'decidedInAgentSession',
  'decidedVia',
  'decidedByIdentitySource',
  'decidedByType',
  'authenticated',
  'decidedAuthMethod',
  'verifiedPresentedDigest',
  'assuranceShortfall',
  'diagnosticDecision',
  'changeRequest',
  // Apply-lifecycle writes (resume scheduler, one-shot claim) must not flip a
  // commit proof captured before they landed.
  'applyClaim',
  'applyResult',
] as const;
const VOLATILE_VETO_FIELDS = ['deliveredAt', 'proceedsAt', 'fallback'] as const;
const omitVolatile = <T extends object>(obj: T, keys: readonly string[]) =>
  Object.fromEntries(Object.entries(obj).filter(([key]) => !keys.includes(key))) as Partial<T>;
const approvalBindingHash = (record: ApprovalRequestRecord) =>
  computeApprovalPayloadHash({
    record: {
      ...omitVolatile(record, VOLATILE_RECORD_FIELDS),
      ...(record.veto ? { veto: omitVolatile(record.veto, VOLATILE_VETO_FIELDS) } : {}),
    },
  });

export function captureExternalApprovalProof(
  requestId: string,
  operationId: string,
  payloadHash: string
): ExternalOperationCommitProof {
  const record = currentApproval(requestId, operationId, payloadHash);
  return {
    kind: 'approval',
    requestId,
    operationId,
    payloadHash,
    recordHash: approvalBindingHash(record),
  };
}

/** Never re-run the mutating gate or charge a budget twice. Its last slot may
 * already have been consumed by this exact admission. */
export function verifyExternalOperationCommitProof(proof: ExternalOperationCommitProof): void {
  if (proof.kind === 'approval') {
    const record = currentApproval(proof.requestId, proof.operationId, proof.payloadHash);
    if (approvalBindingHash(record) !== proof.recordHash)
      throw new Error('[EXTERNAL_APPROVAL_CHANGED] Approval security record changed before commit');
    return;
  }
  const now = new Date();
  const current = findActiveCharter(proof.input.scope, now, proof.input.pathOptions);
  if (
    !current ||
    computeApprovalPayloadHash({ charter: current }) !==
      computeApprovalPayloadHash({ charter: proof.charter })
  )
    throw new Error(
      '[EXTERNAL_CHARTER_CHANGED] Accepted charter was retired, expired, revoked or amended'
    );
  const usage = loadCharterUsage(current, now, proof.input.pathOptions);
  if (current.appetite.tripwires.some((tripwire) => usage.tripwires_hit.includes(tripwire)))
    throw new Error('[EXTERNAL_CHARTER_CHANGED] A standing stop now prohibits this effect');
}
