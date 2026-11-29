/**
 * Approval Gate v1.0
 * Pre-execution enforcement layer that blocks governed operations
 * until required approvals are obtained.
 */

import { resolveApprovalPolicy, type ApprovalPolicyResolution } from './approval-policy.js';
import {
  DEFAULT_HUMAN_ONLY_MIN_ASSURANCE,
  DUAL_KEY_MIN_ASSURANCE,
  strongerAssurance,
} from './approval-assurance.js';
import { nowIso } from '../foundation/time.js';
import { summarizeApprovalGate } from './approval-gate-summary.js';
import {
  evaluateDecisionRights,
  resolveDecisionRightsMatrix,
} from '../organization/decision-rights.js';
import { resolveGoldenRulePriorityOrder, resolveVision } from '../organization/vision-resolver.js';
import {
  createApprovalRequest,
  computeApprovalPayloadHash,
  expireApprovalRequest,
  evaluateApprovalUsability,
  isApprovalRequestExpired,
  isSeparationOfDutiesEnabled,
  listApprovalRequests,
  lookupSessionApprovalCache,
  recordSessionCacheAutoApproval,
  resolveSessionCacheSeed,
  type ApprovalActionDescriptor,
  type ApprovalRequestRecord,
  type ApprovalRequestSource,
  type ApprovalRequesterContext,
} from './approval-store.js';
import { approvalUsabilityRefusal } from './approval-linked-usability.js';
import type { GovernedArtifactRole } from '../workforce/artifact-store.js';
import { auditChain } from './audit-chain.js';
import type { TraceContext } from '../analysis/trace.js';
import { recordGovernanceAction } from './governance-action-recorder.js';
import { notifyOperator } from '../surface/operator-notifications.js';
import type { EventScopeInput } from '../event/event-scope.js';
import {
  isCharterEligiblePolicy,
  runCharterGate,
  type ApprovalGateCharterInput,
} from './approval-gate-charter.js';
import {
  approvalDeliveryCorrelationId,
  buildVetoWindow,
  computeVetoDeadline,
  evaluateVetoWindow,
  VETO_WINDOW_DECIDER,
} from './approval-veto.js';
import { DEFAULT_NOTIFY_VETO_WINDOW_MINUTES } from './autonomy-tier-profile.js';
import { getAutonomousOpsPolicy } from './autonomous-ops-policy.js';
import { isOperationsHalted } from './operations-halt.js';

export interface ApprovalGateParams {
  /** Trusted operation boundary floor; a charter may satisfy it, payload flags cannot remove it. */
  requireApproval?: boolean;
  /** Intent being executed. */
  intentId?: string;
  /** Specific operation (e.g. 'secret:set', 'config:update'). */
  operationId: string;
  /** Who is requesting. */
  agentId: string;
  /** Authenticated role of the caller, resolved securely by the IPC/orchestrator layer. */
  callerRole?: string;
  /** Correlation id to match approval requests. */
  correlationId: string;
  /** Surface channel. */
  channel: string;
  /** Operation-specific data. */
  payload?: Record<string, unknown>;
  /** Optional draft for the approval request; auto-generated if omitted. */
  draft?: {
    title: string;
    summary: string;
    details?: string;
    severity?: 'low' | 'medium' | 'high';
  };
  /** Pipeline trace context — when provided, decision events are emitted into the active span. */
  trace?: TraceContext;
  /**
   * KC-03: action descriptor consulted against the session approval cache.
   * Only short-circuits require_approval -> approved; deny paths and hardened
   * policies (dual-key, injection-suspected) never consult the cache.
   */
  actionDescriptor?: ApprovalActionDescriptor;
  /** KC-03: originating mission/task/agent, persisted for source-scoped cancellation. */
  source?: ApprovalRequestSource;
  /** Trusted pipeline embedding metadata for exact suspended-run resumption. */
  requestedByContext?: ApprovalRequesterContext;
  kind?: ApprovalRequestRecord['kind'];
  /**
   * Trusted caller-side presence signal. `false` means that this boundary is
   * non-interactive and must not create a human approval prompt. Omission is
   * intentionally treated as unknown for backwards compatibility.
   */
  hasHuman?: boolean;
  /** Trusted host explicitly requests a durable decision; this does not attest human presence. */
  enqueueRequest?: boolean;
  /**
   * Trusted registry-derived charter delegation target for a delegable
   * external operation; persisted on the request so `approvals --delegate`
   * can compose an exact-target charter grant from it.
   */
  delegationTarget?: import('./external-operation-target.js').CharterExternalOperationTarget;
  /** Trusted viewer/entity scope for the durable request, separate from payload.scope policy labels. */
  requestScope?: EventScopeInput;
  /** Optional UI capability signal used by callers that model a surface separately. */
  hasUI?: boolean;
  /** Explicit non-interactive mode signal; stronger than an inferred TTY. */
  nonInteractive?: boolean;
  /**
   * ISO expiry stamped on a newly created request. Setting it opts into
   * renewable requests: a matched request whose expiry has lapsed (whatever
   * its status) no longer binds the correlation id, so a rejection or an old
   * approval does not lock the operation forever — a fresh request is opened.
   * Must parse and lie in the future; it is clamped to MAX_APPROVAL_TTL_MS.
   */
  expiresAt?: string;
  /**
   * Accountability charter: facts about the action, supplied by the trusted
   * caller (never from `payload`). With an active charter for `scope` the gate
   * auto-allows work inside the envelope and requires a human for the rest.
   * Omitted, or no charter for the scope: the legacy gate runs unchanged.
   */
  charter?: ApprovalGateCharterInput;
}

export interface ApprovalGateResult {
  /** Actual accepted charter returned only by the delegated admission branch. */
  acceptedCharter?: import('./accountability-charter.js').Charter;
  allowed: boolean;
  status: 'approved' | 'pending' | 'not_required';
  requestId?: string;
  message?: string;
  /**
   * Why a blocked result is blocked, for callers that tell the operator what
   * to do next: `created` (new request opened), `pending` (an open request
   * awaits a decision), `rejected` / `expired` / `effect_mismatch` (a matched
   * request binds the correlation id and must lapse or be superseded), or
   * `human_required` (non-interactive boundary, no request opened).
   */
  requestStatus?:
    | 'created'
    | 'pending'
    | 'rejected'
    | 'expired'
    | 'effect_mismatch'
    | 'human_required'
    /** HOTL notify tier: a bounded veto-window request awaits its window. */
    | 'veto_window';
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((entry) => String(entry).trim()).filter(Boolean);
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Resolve human presence from trusted execution metadata.
 *
 * The result is tri-state: `undefined` means the caller did not provide a
 * presence decision and preserves legacy approval behaviour. User payload
 * fields are deliberately not consulted here; presence belongs to the
 * execution/surface boundary, not to an operation's untrusted parameters.
 */
export function hasHuman(
  input: Pick<ApprovalGateParams, 'hasHuman' | 'hasUI' | 'nonInteractive'>
): boolean | undefined {
  if (input.nonInteractive === true) return false;
  if (typeof input.hasHuman === 'boolean') return input.hasHuman;
  if (typeof input.hasUI === 'boolean') return input.hasUI;
  if (typeof input.nonInteractive === 'boolean') return !input.nonInteractive;
  return undefined;
}

function extractDecisionRightsContext(
  agentId: string,
  callerRole?: string,
  payload?: Record<string, unknown>
): {
  tenantSlug?: string;
  decisionType?: string;
  actorRole?: string;
  amount?: number;
  riskLevel?: string;
} {
  const payloadData = payload || {};
  const tenantSlug = firstString(
    payloadData.tenant_slug,
    payloadData.tenantSlug,
    payloadData.company_id
  );
  const decisionType = firstString(
    payloadData.decision_type,
    payloadData.decisionType,
    payloadData.operation_type
  );
  // SEC-FIX: Do not use process.env.MISSION_ROLE to avoid confused deputy in IPC scenarios.
  // The callerRole must be securely resolved and passed by the IPC/orchestrator boundary.
  const actorRole = callerRole || agentId;
  const amountValue = payloadData.amount_jpy ?? payloadData.amount ?? payloadData.value;
  const amount =
    typeof amountValue === 'number'
      ? amountValue
      : typeof amountValue === 'string' &&
          amountValue.trim() &&
          Number.isFinite(Number(amountValue))
        ? Number(amountValue)
        : undefined;
  const riskLevel = firstString(payloadData.risk_level, payloadData.riskLevel, payloadData.risk);
  return {
    tenantSlug,
    decisionType,
    actorRole,
    amount,
    riskLevel,
  };
}

function buildApprovalDraft(params: {
  operationId: string;
  agentId: string;
  correlationId: string;
  payload?: Record<string, unknown>;
  intentId?: string;
}): { title: string; summary: string; details: string; severity: 'low' | 'medium' | 'high' } {
  const payload = params.payload || {};
  const artifactRefs = toStringList(
    payload.artifacts ??
      payload.artifactRefs ??
      payload.artifact_refs ??
      payload.outputs ??
      payload.output_refs
  );
  const approvalBoundaryRaw =
    payload.approvalBoundary ?? payload.approval_boundary ?? payload.approval_boundary_summary;
  const approvalBoundary =
    approvalBoundaryRaw && typeof approvalBoundaryRaw === 'object'
      ? (approvalBoundaryRaw as { requiredFor?: string[]; defaultAction?: string })
      : undefined;
  const rationale = firstString(
    payload.rationale,
    payload.reason,
    payload.justification,
    payload.context_rationale
  );
  const acceptanceCriteria = toStringList(
    payload.acceptance_criteria ??
      payload.acceptanceCriteria ??
      payload.remaining_acceptance_criteria
  );
  const expectedOutputs = toStringList(
    payload.expected_outputs ?? payload.expectedOutputs ?? payload.artifacts
  );
  const consequences = toStringList(
    payload.consequences ?? payload.impacts ?? payload.resulting_effects
  );
  const severity = (() => {
    const value = firstString(payload.severity, payload.risk_level, payload.riskLevel);
    if (value === 'high' || value === 'critical') return 'high';
    if (value === 'low' || value === 'medium') return value;
    return 'medium';
  })();
  const summary = summarizeApprovalGate({
    taskId: params.operationId,
    artifacts: artifactRefs,
    approvalBoundary:
      approvalBoundary && Array.isArray(approvalBoundary.requiredFor)
        ? {
            requiredFor: approvalBoundary.requiredFor,
            defaultAction: (approvalBoundary.defaultAction as any) || 'requires-human-approval',
          }
        : undefined,
  });
  const details = [
    `Operation: ${params.operationId}`,
    `Agent: ${params.agentId}`,
    `Correlation: ${params.correlationId}`,
    '',
    'Rationale:',
    `- ${rationale || 'not provided'}`,
    '',
    'Acceptance criteria:',
    acceptanceCriteria.length > 0
      ? acceptanceCriteria.map((entry) => `- ${entry}`).join('\n')
      : '- none provided',
    '',
    'Expected outputs:',
    expectedOutputs.length > 0
      ? expectedOutputs.map((entry) => `- ${entry}`).join('\n')
      : '- none provided',
    '',
    'Consequences:',
    consequences.length > 0
      ? consequences.map((entry) => `- ${entry}`).join('\n')
      : '- not provided',
    '',
    summary,
  ].join('\n');

  return {
    title: `Approval required: ${params.operationId}`,
    summary,
    details,
    severity,
  };
}

/** Longest lifetime a renewable request may be stamped with. */
export const MAX_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Expired status, or an expiry that has passed (a malformed expiry counts as passed). */
function isLapsedRequest(record: ApprovalRequestRecord, now: number): boolean {
  return record.status === 'expired' || isApprovalRequestExpired(record, now);
}

/**
 * Caller-supplied expiry, checked against the real clock: unparsable or
 * non-future values are refused, far-future ones clamped to the max TTL.
 */
function clampRenewableExpiry(
  expiresAt: string,
  now: number
): { value: string } | { error: string } {
  const parsed = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return { error: `expiresAt '${String(expiresAt)}' is not a valid timestamp` };
  }
  if (parsed <= now) return { error: 'expiresAt is not in the future' };
  return { value: new Date(Math.min(parsed, now + MAX_APPROVAL_TTL_MS)).toISOString() };
}

/**
 * Enforce the approval gate before executing a governed operation.
 *
 * 1. Evaluates the approval policy for the given intent/payload.
 * 2. If no approval is required, returns immediately.
 * 3. Otherwise looks for an existing approved/pending request that
 *    matches the correlationId, or creates a new one.
 */
export function enforceApprovalGate(
  params: ApprovalGateParams,
  // Approval persistence needs coordination IO, never mission lifecycle authority.
  role: GovernedArtifactRole = 'infrastructure_sentinel'
): ApprovalGateResult {
  const { intentId, operationId, agentId, callerRole, correlationId, channel, payload, trace } =
    params;
  recordGovernanceAction(agentId, 'approval_gate', operationId, false);

  const decisionRightsContext = extractDecisionRightsContext(agentId, callerRole, payload);
  const decisionRightsMatrix =
    decisionRightsContext.decisionType || decisionRightsContext.tenantSlug
      ? resolveDecisionRightsMatrix(decisionRightsContext.tenantSlug ?? null)
      : null;
  const decisionRightsEvaluation = evaluateDecisionRights(
    decisionRightsMatrix,
    decisionRightsContext
  );

  // Resolve floors before any delegated allow. Strict posture can preserve an
  // ordinary base rule id, so the id alone does not describe its safety floor.
  const resolvedPolicy = resolveApprovalPolicy({ intentId, payload });
  const delegationEligible = isCharterEligiblePolicy(resolvedPolicy);

  const charterOutcome = params.charter
    ? runCharterGate({
        charter: params.charter,
        agentId,
        operationId,
        intentId,
        correlationId,
        payload,
        decisionRightsEscalates: decisionRightsEvaluation?.requiresEscalation === true,
        decisionRightsCharterDelegable:
          decisionRightsEvaluation?.escalationKind === 'human_acceptance' &&
          decisionRightsEvaluation.charterDelegable,
      })
    : ({ kind: 'none' } as const);
  if (charterOutcome.kind === 'stop') {
    return { allowed: false, status: 'pending', message: charterOutcome.message };
  }
  if (charterOutcome.kind === 'allow' && delegationEligible) {
    return {
      allowed: true,
      status: 'not_required',
      message: charterOutcome.message,
      acceptedCharter: charterOutcome.acceptedCharter,
    };
  }
  // Outside the charter: a human decides, even where decision rights or the
  // legacy policy would have let the action through (the charter only tightens).
  // A matrix escalation needs a human whether or not a policy rule lists its type.
  const charterForcesApproval = charterOutcome.kind === 'require_approval';
  const decisionRightsForcesApproval = decisionRightsEvaluation?.requiresEscalation === true;
  const forceApproval =
    params.requireApproval === true || charterForcesApproval || decisionRightsForcesApproval;

  if (
    !forceApproval &&
    delegationEligible &&
    decisionRightsEvaluation &&
    !decisionRightsEvaluation.requiresEscalation
  ) {
    const goldenRulePriority = resolveGoldenRulePriorityOrder(
      resolveVision(decisionRightsContext.tenantSlug ?? null)
    );
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'allowed',
      reason: `Decision rights allow ${decisionRightsEvaluation.decisionType}`,
      metadata: {
        correlationId,
        intentId,
        decisionType: decisionRightsEvaluation.decisionType,
        decisionRightsSource: decisionRightsMatrix?.source_path,
        goldenRulePriority,
      },
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:allowed`, false);
    return {
      allowed: true,
      status: 'not_required',
      message: `Decision rights allow ${decisionRightsEvaluation.decisionType}`,
    };
  }

  // --- Step 1: Resolve policy ---
  const policy: ApprovalPolicyResolution =
    forceApproval && !resolvedPolicy.requiresApproval
      ? {
          requiresApproval: true,
          missingRequirements: ['approval_confirmation'],
          matchedRuleId: charterForcesApproval
            ? 'charter-outside-envelope'
            : 'decision-rights-escalation',
        }
      : resolvedPolicy;

  // HOTL tier profile: a 'notify' intent takes the bounded veto-window path —
  // the request is created as a veto request (silence=consent) instead of a
  // human_only block. A caller's `requireApproval` asserts that a *governed
  // request must exist* — a veto-window request satisfies it, so it does not
  // block this path (request-less `auto` stays blocked by forceApproval above).
  // Human-required floors — runtime mandatoryApproval, a charter outside its
  // envelope, a decision-rights escalation — still produce real human gates.
  const humanForced = charterForcesApproval || decisionRightsForcesApproval;
  const vetoTierActive =
    policy.profileTier === 'notify' && !policy.mandatoryApproval && !humanForced;

  if (!policy.requiresApproval) {
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'allowed',
      reason: 'No approval required by policy',
      metadata: {
        correlationId,
        intentId,
        matchedRuleId: policy.matchedRuleId,
        ...(policy.profileId ? { profileId: policy.profileId } : {}),
        // Distinguishes "policy never required approval" from "profile
        // demoted this intent to auto" — the strongest HOTL relaxation.
        ...(policy.profileTier ? { profileTier: policy.profileTier } : {}),
      },
    });
    trace?.addEvent('approval.not_required', {
      operation_id: operationId,
      agent_id: agentId,
      matched_rule_id: policy.matchedRuleId ?? '',
      ...(policy.profileId ? { profile_id: policy.profileId } : {}),
      ...(policy.profileTier ? { profile_tier: policy.profileTier } : {}),
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:allowed`, false);
    return { allowed: true, status: 'not_required', message: 'No approval required' };
  }

  // Renewable expiry is validated against the real clock, never a caller's.
  const now = Date.now();
  let renewableExpiresAt: string | undefined;
  if (params.expiresAt !== undefined) {
    const expiry = clampRenewableExpiry(params.expiresAt, now);
    if ('error' in expiry) {
      const reason = `[APPROVAL_EXPIRY_INVALID] ${expiry.error}`;
      auditChain.record({
        agentId,
        action: 'approval_gate',
        operation: operationId,
        result: 'denied',
        reason,
        metadata: { correlationId, intentId },
      });
      recordGovernanceAction(agentId, 'approval_gate', `${operationId}:denied`, true);
      return { allowed: false, status: 'pending', message: reason };
    }
    renewableExpiresAt = expiry.value;
  }

  // --- Step 2: Search for an existing request matching this correlationId ---
  // The request scope narrows the lookup to its own tenant's partition
  // (approval-store-location.ts) instead of probing every tenant.
  const existing = listApprovalRequests({
    storageChannels: [channel],
    ...(params.requestScope ? { scope: params.requestScope } : {}),
  });
  const sameCorrelation = existing.filter(
    (r: ApprovalRequestRecord) => r.correlationId === correlationId
  );
  if (renewableExpiresAt !== undefined) {
    // A lapsed pending request is closed for good so it cannot be decided late.
    for (const record of sameCorrelation) {
      if (record.status !== 'pending' || !isApprovalRequestExpired(record, now)) continue;
      try {
        expireApprovalRequest(role, {
          channel: record.channel,
          storageChannel: channel,
          requestId: record.id,
        });
      } catch {
        /* the request stays unmatched either way; persistence is best-effort */
      }
    }
  }
  // Separation of duties: an approved record whose decision fails the check
  // (e.g. a self-approval recorded while the setting was off) never grants
  // the effect and never binds the correlation id — it is skipped without
  // auditing (this runs on every call), so a fresh request is opened below
  // instead of leaving the operation stuck on an unusable approval.
  const unusable: ApprovalRequestRecord[] = [];
  const isUsableCandidate = (r: ApprovalRequestRecord): boolean => {
    if (r.status !== 'approved' || !evaluateApprovalUsability(r)) return true;
    unusable.push(r);
    return false;
  };
  const expectedPayloadHash = computeApprovalPayloadHash(payload);
  // A veto request announces one exact payload: silence consents to the hash
  // the notification carried. A different payload is a different announcement
  // — the record never matches this call (it neither satisfies nor vetoes it),
  // so the call opens its own bounded-pending request below.
  const vetoBindingCovers = (r: ApprovalRequestRecord): boolean =>
    r.veto === undefined // non-veto records bind through accountability, checked below
      ? true
      : r.veto.payloadHash === undefined
        ? params.requireApproval !== true // an unbound veto cannot satisfy requireApproval
        : r.veto.payloadHash === expectedPayloadHash &&
          (r.veto.effectBinding === undefined || r.veto.effectBinding === operationId);
  const matched =
    renewableExpiresAt === undefined
      ? sameCorrelation.find(
          (r: ApprovalRequestRecord) =>
            r.status !== 'expired' &&
            // A pending veto whose own deadline lapsed is dead — skipping it
            // opens a fresh bounded request instead of diverging between the
            // gate (elapsed → allowed) and the commit proof (expired → throw).
            !(r.status === 'pending' && r.veto && isApprovalRequestExpired(r, now)) &&
            isUsableCandidate(r) &&
            vetoBindingCovers(r)
        )
      : sameCorrelation.find(
          (r: ApprovalRequestRecord) =>
            !isLapsedRequest(r, now) && isUsableCandidate(r) && vetoBindingCovers(r)
        );
  // Audit the refusal once — only when no usable candidate remains, i.e. on
  // the call that opens the replacement request — and for the most recently
  // decided unusable approval.
  const latestUnusable = unusable.reduce<ApprovalRequestRecord | undefined>(
    (latest, r) =>
      !latest ||
      String(r.decidedAt ?? r.requestedAt) > String(latest.decidedAt ?? latest.requestedAt)
        ? r
        : latest,
    undefined
  );
  const staleRefusal =
    !matched && latestUnusable
      ? approvalUsabilityRefusal(latestUnusable, 'approval_gate')
      : undefined;
  if (staleRefusal && latestUnusable) {
    trace?.addEvent('approval.blocked', {
      operation_id: operationId,
      agent_id: agentId,
      request_id: latestUnusable.id,
      request_status: latestUnusable.status,
      reason: staleRefusal,
    });
  }

  if (matched) {
    // An approved record that carries an expiry must not be reused past it —
    // otherwise a single human "yes" becomes a standing, permanent grant
    // (security review CR-4). A malformed expiry counts as passed; records
    // with no expiresAt keep prior behavior.
    const approvalExpired = matched.status === 'approved' && isApprovalRequestExpired(matched, now);

    // A veto record binds through veto.* — veto + human_only accountability is
    // a policy violation, so accountability is absent on every veto request.
    const bindingMismatch =
      (params.requireApproval === true || matched.accountability?.finalDecision === 'human_only') &&
      (matched.veto
        ? matched.veto.payloadHash !== expectedPayloadHash ||
          (matched.veto.effectBinding !== undefined && matched.veto.effectBinding !== operationId)
        : matched.accountability?.payloadHash !== expectedPayloadHash ||
          matched.accountability?.effectBinding !== operationId);

    if (matched.status === 'approved' && !approvalExpired && !bindingMismatch) {
      auditChain.record({
        agentId,
        action: 'approval_gate',
        operation: operationId,
        result: 'allowed',
        reason: 'Existing approval found',
        metadata: { correlationId, intentId, approvalId: matched.id },
      });
      trace?.addEvent('approval.granted', {
        operation_id: operationId,
        agent_id: agentId,
        request_id: matched.id,
        decided_by: matched.decidedBy ?? 'unknown',
        decided_at: matched.decidedAt ?? 'unknown',
      });
      recordGovernanceAction(agentId, 'approval_gate', `${operationId}:allowed`, false);
      return {
        allowed: true,
        status: 'approved',
        requestId: matched.id,
        message: `Approved by ${matched.decidedBy ?? 'unknown'} at ${matched.decidedAt ?? 'unknown'}`,
      };
    }

    // HOTL notify tier: a pending request carrying a veto window has already
    // settled its outcome once the window elapsed — silence consented to the
    // announced payload. The gate evaluates, never decides: the record stays
    // pending and is formally decided by tickVetoWindows or a human through
    // the approval-store choke point (decisions are never written here — that
    // path pulls the whole mission-steering/LLM-provider subgraph into every
    // caller's reachability). A counting window stays bounded-pending; an
    // undelivered one becomes an ordinary human decision below.
    if (matched.status === 'pending' && matched.veto) {
      const vetoState = evaluateVetoWindow(matched.veto, now);
      // P1-9: while the operator has halted operations, silent consent must not
      // turn into action — the record stays bounded-pending exactly as
      // tickVetoWindows leaves it.
      if (vetoState === 'elapsed' && !isOperationsHalted()) {
        auditChain.record({
          agentId,
          action: 'approval_gate',
          operation: operationId,
          result: 'allowed',
          reason: 'Veto window elapsed without objection',
          metadata: {
            correlationId,
            intentId,
            requestId: matched.id,
            profileId: policy.profileId,
            profileTier: policy.profileTier,
          },
        });
        trace?.addEvent('approval.granted', {
          operation_id: operationId,
          agent_id: agentId,
          request_id: matched.id,
          decided_by: VETO_WINDOW_DECIDER,
        });
        recordGovernanceAction(agentId, 'approval_gate', `${operationId}:allowed`, false);
        return {
          allowed: true,
          status: 'approved',
          requestId: matched.id,
          message: 'Veto window elapsed without objection; auto-approved by policy',
        };
      }
      if (vetoState === 'awaiting_delivery' || vetoState === 'counting') {
        auditChain.record({
          agentId,
          action: 'approval_gate',
          operation: operationId,
          result: 'denied',
          reason: `Veto window ${vetoState} (proceedsAt: ${matched.veto.proceedsAt ?? 'pending delivery'})`,
          metadata: {
            correlationId,
            intentId,
            requestId: matched.id,
            vetoState,
            profileId: policy.profileId,
            profileTier: policy.profileTier,
          },
        });
        trace?.addEvent('approval.blocked', {
          operation_id: operationId,
          agent_id: agentId,
          request_id: matched.id,
          request_status: 'veto_window',
          reason: `veto window ${vetoState}`,
        });
        recordGovernanceAction(agentId, 'approval_gate', `${operationId}:pending`, true);
        return {
          allowed: false,
          status: 'pending',
          requestId: matched.id,
          requestStatus: 'veto_window',
          message:
            vetoState === 'awaiting_delivery'
              ? `Veto notification not yet delivered; window starts on delivery (request ${matched.id})`
              : `Veto window counting; proceeds at ${matched.veto.proceedsAt ?? 'unknown'} unless objected`,
        };
      }
    }

    // Pending, expired, rejected, or approved-but-expired — block execution.
    const effectiveStatus = bindingMismatch
      ? 'effect_mismatch'
      : approvalExpired
        ? 'expired'
        : matched.status;
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'denied',
      reason: `Existing request is ${effectiveStatus}`,
      metadata: {
        correlationId,
        intentId,
        requestId: matched.id,
        requestStatus: effectiveStatus,
      },
    });
    trace?.addEvent('approval.blocked', {
      operation_id: operationId,
      agent_id: agentId,
      request_id: matched.id,
      request_status: matched.status,
      reason: `existing request is ${matched.status}`,
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:denied`, true);
    return {
      allowed: false,
      status: 'pending',
      requestId: matched.id,
      message:
        matched.status === 'pending' &&
        matched.veto &&
        evaluateVetoWindow(matched.veto, now) === 'elapsed'
          ? `Veto window elapsed but operations are halted; silent consent is frozen until the halt clears (request ${matched.id})`
          : `Approval request ${matched.id} is ${effectiveStatus}`,
      ...(effectiveStatus === 'pending' ||
      effectiveStatus === 'rejected' ||
      effectiveStatus === 'expired' ||
      effectiveStatus === 'effect_mismatch'
        ? { requestStatus: effectiveStatus }
        : {}),
    };
  }

  // --- Step 2.5 (KC-03): session action cache ---
  // Reached only when policy says require_approval and no existing request
  // matches this correlationId — deny verdicts (rejected/expired/mismatched
  // requests) returned above and are never short-circuited. Hardened policies
  // (dual-key = tier-sensitive secrets, injection-suspected override) bypass
  // the cache entirely, and the descriptor must name this exact operation.
  // Mandatory floors (incl. strict-posture-floor, which always sets
  // mandatoryApproval) are never cache-eligible.
  const sessionCacheEligible =
    !policy.mandatoryApproval &&
    policy.matchedRuleId !== 'injection-suspected-override' &&
    !policy.missingRequirements.includes('dual_key_confirmation');
  const descriptor = params.actionDescriptor;
  const cached =
    descriptor &&
    sessionCacheEligible &&
    descriptor.action.trim().toLowerCase() === operationId.trim().toLowerCase()
      ? lookupSessionApprovalCache(descriptor, Date.now(), {
          agentId,
          payloadHash: computeApprovalPayloadHash(payload),
          effectBinding: operationId,
          source: params.source,
        })
      : null;
  // A standing session grant is only as good as the decision that seeded it:
  // re-check that decision (revoked — possibly from another process — or
  // unusable under the current separation-of-duties setting). An unusable
  // seed falls through to opening a fresh request. With the setting off a
  // seed record that can no longer be read keeps the cached grant, as before.
  const cachedUsable =
    cached !== null &&
    (() => {
      // A tenant seed that cannot be found or read where it was stored is
      // unusable; only a vanished system-tree seed keeps the legacy rule.
      const seed = resolveSessionCacheSeed(cached);
      if (seed.status === 'unusable') return false;
      if (seed.status === 'missing') return !isSeparationOfDutiesEnabled();
      return !approvalUsabilityRefusal(seed.record, 'approval_gate_session_cache');
    })();
  if (cached && cachedUsable) {
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'allowed',
      reason: 'auto_approved_via_session_cache',
      metadata: {
        correlationId,
        intentId,
        approvalId: cached.grantedByRequestId,
        sessionCacheKey: cached.key,
        grantedBy: cached.grantedBy,
        grantedAt: cached.grantedAt,
      },
    });
    recordSessionCacheAutoApproval(role, {
      entry: cached,
      operationId,
      agentId,
      correlationId,
    });
    trace?.addEvent('approval.auto_approved_via_session_cache', {
      operation_id: operationId,
      agent_id: agentId,
      request_id: cached.grantedByRequestId,
      granted_by: cached.grantedBy,
      granted_at: cached.grantedAt,
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:allowed`, false);
    return {
      allowed: true,
      status: 'approved',
      requestId: cached.grantedByRequestId,
      message: `Auto-approved via session cache (granted by ${cached.grantedBy} at ${cached.grantedAt})`,
    };
  }

  // --- Step 3: Create a new approval request ---
  const draft =
    params.draft ?? buildApprovalDraft({ operationId, agentId, correlationId, payload, intentId });

  // A veto-tier request is bounded-pending, not human-required — it proceeds
  // on its own once the delivery-confirmed window elapses.
  if (hasHuman(params) === false && params.enqueueRequest !== true && !vetoTierActive) {
    const reason =
      'Human approval is required, but this execution boundary has no interactive human present ' +
      '| next: decide outside this boundary — if a caller printed an approval request id, ' +
      '`pnpm kyberion approvals --approve <id> --new-window` opens an OS terminal for the human; ' +
      "otherwise run the same command at the operator's own terminal or in a signed-in " +
      'Concierge/Chronos session; for recurring work, a project-trust manifest (terminal runs) ' +
      'or a delegated grant removes the ask ' +
      '| note: no approval request was created at this boundary — if you need one a human ' +
      'can decide asynchronously, put the step inside a pipeline ADF and open project-trust ' +
      '(`pnpm kyberion project-trust request <file>`), or re-run under a caller that enqueues requests';
    auditChain.record({
      agentId,
      action: 'approval_gate',
      operation: operationId,
      result: 'denied',
      reason,
      metadata: { correlationId, intentId, humanPresence: false },
    });
    trace?.addEvent('approval.blocked', {
      operation_id: operationId,
      agent_id: agentId,
      reason: 'human_required_non_interactive',
    });
    recordGovernanceAction(agentId, 'approval_gate', `${operationId}:denied`, true);
    return {
      allowed: false,
      status: 'pending',
      message: `[HUMAN_REQUIRED] ${reason}`,
      requestStatus: 'human_required',
    };
  }

  // Internal-admission shape: the gate's request carries its authorization
  // subject (`intent:` axis when an intent id drives the decision, the
  // operation id otherwise), so routing/measurement resolve through the
  // unified registry. Storage domain still comes from the caller's channel —
  // declared `approvalDomain` values engage once subjects declare one.
  const vetoWindow = vetoTierActive
    ? {
        ...buildVetoWindow({
          windowMinutes: policy.profileVetoWindowMinutes ?? DEFAULT_NOTIFY_VETO_WINDOW_MINUTES,
          activeHours: gateActiveHours(),
          now,
        }),
        // The window announces this exact payload — silence consents to it
        // alone, so a later call with different content opens its own request.
        payloadHash: expectedPayloadHash,
        effectBinding: operationId,
      }
    : undefined;
  // A veto request must outlive its own window: expiry = worst-case proceeds
  // (delivery at the grace deadline, then the full window of active minutes)
  // + margin, or the caller-requested expiry if later. An uncomputable
  // deadline keeps the caller's expiry — that window falls back to a human
  // decision anyway.
  const vetoExpiresAt = (() => {
    if (!vetoWindow) return renewableExpiresAt;
    const bound = computeVetoDeadline(
      Date.parse(vetoWindow.deliveryDeadlineAt),
      vetoWindow.windowMinutes,
      vetoWindow.activeHours
    );
    const boundMs = bound ? bound.getTime() + 30 * 60_000 : 0;
    const requestedMs = renewableExpiresAt ? Date.parse(renewableExpiresAt) : 0;
    const chosen = Math.max(boundMs, requestedMs);
    return chosen > 0 ? new Date(chosen).toISOString() : undefined;
  })();
  const record = createApprovalRequest(role, {
    subject: intentId ? `intent:${intentId}` : operationId,
    channel,
    threadTs: nowIso(),
    correlationId,
    ...(vetoExpiresAt !== undefined ? { expiresAt: vetoExpiresAt } : {}),
    requestedBy:
      params.kind === 'mission_gate' && params.requestedByContext
        ? params.requestedByContext.actorId
        : agentId,
    ...(params.kind ? { kind: params.kind } : {}),
    ...(params.requestedByContext ? { requestedByContext: params.requestedByContext } : {}),
    ...(params.delegationTarget ? { delegationTarget: params.delegationTarget } : {}),
    draft,
    ...(params.requestScope ? { scope: params.requestScope } : {}),
    source: params.source,
    // A veto request carries no accountability block at all — finalDecision
    // is required to be 'human_only' there, and a veto+human_only pair is a
    // policy violation (approval-request-create.ts). The correlation id and
    // veto window are the binding surface, as with every veto request.
    ...(vetoWindow
      ? {}
      : {
          accountability: {
            finalDecision: 'human_only' as const,
            min_assurance: strongerAssurance(
              policy.missingRequirements.includes('dual_key_confirmation')
                ? DUAL_KEY_MIN_ASSURANCE
                : DEFAULT_HUMAN_ONLY_MIN_ASSURANCE,
              policy.minAssurance ?? DEFAULT_HUMAN_ONLY_MIN_ASSURANCE
            ),
            ...(policy.matchedRuleId ? { policy_rule_id: policy.matchedRuleId } : {}),
            payloadHash: computeApprovalPayloadHash(payload),
            effectBinding: operationId,
          },
        }),
    ...(vetoWindow ? { veto: vetoWindow } : {}),
  });

  auditChain.record({
    agentId,
    action: 'approval_gate',
    operation: operationId,
    result: 'denied',
    reason: vetoWindow
      ? `Veto-tier request created; proceeds after ${vetoWindow.windowMinutes} delivered active minutes (profile '${policy.profileId ?? 'unknown'}')`
      : 'New approval request created; awaiting decision',
    metadata: {
      correlationId,
      intentId,
      requestId: record.id,
      ...(vetoWindow ? { vetoState: 'awaiting_delivery' as const } : {}),
      ...(policy.profileId ? { profileId: policy.profileId } : {}),
      ...(policy.profileTier ? { profileTier: policy.profileTier } : {}),
    },
  });
  trace?.addEvent('approval.blocked', {
    operation_id: operationId,
    agent_id: agentId,
    request_id: record.id,
    request_status: vetoWindow ? 'veto_window' : 'pending_new',
    reason: vetoWindow
      ? 'veto-tier request created; bounded pending'
      : 'new approval request created; awaiting decision',
  });
  recordGovernanceAction(agentId, 'approval_gate', `${operationId}:pending`, true);
  void notifyOperator('approval_required', {
    title: draft.title || `Approval required: ${operationId}`,
    body: draft.summary || `Agent ${agentId} requested ${operationId}.`,
    link_hint: `approval request ${record.id}`,
    // Veto requests use the delivery-tracked correlation id so an outbox
    // delivery receipt starts their clock (recordApprovalDeliveryReceipt).
    correlation_id: vetoWindow ? approvalDeliveryCorrelationId(record) : record.id,
  });

  return {
    allowed: false,
    status: 'pending',
    requestId: record.id,
    requestStatus: vetoWindow ? 'veto_window' : 'created',
    message: vetoWindow
      ? `Veto-tier request ${record.id} created; proceeds after ${vetoWindow.windowMinutes} delivered active minutes unless objected (profile '${policy.profileId ?? 'unknown'}')`
      : decisionRightsEvaluation?.escalationReason && decisionRightsEvaluation.requiresEscalation
        ? `Approval request ${record.id} created; ${decisionRightsEvaluation.escalationReason}`
        : `Approval request ${record.id} created; awaiting decision`,
  };
}

/** Active-hours config for veto clocks; an unreadable ops policy reads as always-active. */
function gateActiveHours(): ReturnType<typeof getAutonomousOpsPolicy>['active_hours'] {
  try {
    return getAutonomousOpsPolicy().active_hours;
  } catch {
    return undefined;
  }
}
