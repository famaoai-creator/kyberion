/**
 * Canonical policy-decision envelope.
 *
 * ~90 governed `*-policy.json` files are each evaluated by a domain-specific
 * module (asymmetric de-obfuscation in shell-command-policy, host set algebra
 * in egress-policy, the YAML rules in policy-engine, …). Their *evaluation*
 * semantics are intentionally heterogeneous; this module standardizes only
 * their *output*: one envelope shape, one normalized verdict vocabulary, and
 * one audit-metadata projection so a "was this allowed?" query has a single
 * answer regardless of which evaluator produced the decision.
 *
 * Not to be confused with `policy-engine.ts`'s `PolicyDecision` — that type
 * is the YAML engine's evaluation result (`{allowed, action}`); the envelope
 * here is the recorded-decision shape any evaluator's result is projected
 * into. Audit `action` names intentionally stay site-specific
 * (`policy_violation`, `egress_request`, …) — the *data* is canonical, not
 * the audit action label.
 *
 * Layering contract: this module is pure data + a logger. It must stay below
 * the secure-io bootstrap boundary — it cannot import secure-io, audit-chain,
 * or any evaluator module. Inputs are structural so domains never need to
 * depend on each other to produce an envelope. The caller that already holds
 * an audit path (secure-io, network.ts, hook adapters) projects the envelope
 * into its existing `auditChain.record{,Deferrable}` call; this module never
 * writes audit itself.
 */

import { createLogger } from '../logger.js';
import { isRecord } from '../foundation/primitives.js';

const logger = createLogger('policy-decision');

/**
 * Effect a policy decision has on the operation it judged.
 *
 *  - `allow`            the operation may proceed
 *  - `deny`             the operation is refused now
 *  - `require_approval` the operation is held pending a human decision
 *  - `defer`            the evaluator could not determine an effect
 *                       (postponed, indeterminate, or unmapped input)
 *  - `inform`           the decision is informational only and does not gate
 */
export type NormalizedPolicyVerdict = 'allow' | 'deny' | 'require_approval' | 'defer' | 'inform';

/** All declared normalized verdicts — membership test order is arbitrary. */
export const NORMALIZED_POLICY_VERDICTS: readonly NormalizedPolicyVerdict[] = [
  'allow',
  'deny',
  'require_approval',
  'defer',
  'inform',
] as const;

/**
 * Literal → normalized verdict table. Only literals that plausibly appear on
 * a gating/policy decision are mapped deliberately; review-grade outcomes
 * (improved, helped, looks_good, …) and anything unmapped degrade to `defer`
 * — indeterminate is the honest fail-safe, never a guessed allow or deny.
 *
 * Exported for inspection/tests; callers should normalize through
 * {@link normalizePolicyVerdict}, which handles casing/whitespace — direct
 * table lookup is case-sensitive and bypasses the unmapped-literal warning.
 */
export const VERDICT_NORMALIZATION: Readonly<Record<string, NormalizedPolicyVerdict>> = {
  allow: 'allow',
  allowed: 'allow',
  approve: 'allow',
  approved: 'allow',
  accept: 'allow',
  accepted: 'allow',
  pass: 'allow',
  passed: 'allow',
  ok: 'allow',
  ready: 'allow',
  grant: 'allow',
  granted: 'allow',
  permit: 'allow',
  permitted: 'allow',
  go: 'allow',
  yes: 'allow',
  deny: 'deny',
  denied: 'deny',
  reject: 'deny',
  rejected: 'deny',
  block: 'deny',
  blocked: 'deny',
  refuse: 'deny',
  refused: 'deny',
  forbid: 'deny',
  forbidden: 'deny',
  fail: 'deny',
  failed: 'deny',
  no_go: 'deny',
  violation: 'deny',
  require_approval: 'require_approval',
  needs_approval: 'require_approval',
  approval_required: 'require_approval',
  escalate: 'require_approval',
  escalated: 'require_approval',
  require_review: 'require_approval',
  review_required: 'require_approval',
  conditional_go: 'require_approval',
  changes_requested: 'require_approval',
  concerns: 'require_approval',
  defer: 'defer',
  deferred: 'defer',
  pending: 'defer',
  indeterminate: 'defer',
  unknown: 'defer',
  unmeasurable: 'defer',
  unprobed: 'defer',
  unproven: 'defer',
  unregistered: 'defer',
  malformed: 'defer',
  broken: 'defer',
  no_history: 'defer',
  no_change: 'defer',
  skip: 'defer',
  skipped: 'defer',
  maybe: 'defer',
  mixed: 'defer',
  partial: 'defer',
  open: 'defer',
  stale: 'defer',
  suspended: 'defer',
  conflict: 'defer',
  confounded: 'defer',
  inform: 'inform',
  audit: 'inform',
  warn: 'inform',
  warning: 'inform',
  notice: 'inform',
  observed: 'inform',
  note: 'inform',
  reviewed: 'inform',
  registered: 'inform',
  retired: 'inform',
  supported: 'inform',
};

/**
 * Normalize a domain-specific verdict literal. Matching is exact after
 * lowercase+trim; anything unmapped returns `defer` and logs a warning so a
 * typo'd or novel literal surfaces as a mapping-table gap instead of
 * silently degrading.
 */
export function normalizePolicyVerdict(rawVerdict: unknown): NormalizedPolicyVerdict {
  if (typeof rawVerdict !== 'string') return 'defer';
  const key = rawVerdict.trim().toLowerCase();
  // Own-property lookup only — a plain-object table inherits Object.prototype,
  // so 'constructor'/'toString'/'__proto__' would otherwise "map" to inherited
  // members and escape the unmapped-literal degradation path entirely.
  const mapped = Object.prototype.hasOwnProperty.call(VERDICT_NORMALIZATION, key)
    ? VERDICT_NORMALIZATION[key]
    : undefined;
  if (mapped === undefined && key !== '') {
    logger.warn(
      `[POLICY_DECISION] unmapped verdict literal ${JSON.stringify(rawVerdict)} — normalizing to 'defer'; add it to VERDICT_NORMALIZATION if it is a real gating verdict`
    );
  }
  return mapped ?? 'defer';
}

/**
 * The canonical shape every policy evaluator's decision is reported as.
 * Pure data — constructing one performs no I/O and writes nothing.
 */
export interface PolicyDecisionEnvelope {
  /** Identifier of the policy that produced the decision (e.g. 'egress-policy'). */
  policy_id: string;
  /** Normalized effect — the field consumers should branch on. */
  verdict: NormalizedPolicyVerdict;
  /** The evaluator's own verdict literal, preserved for fidelity. */
  raw_verdict: string;
  /** Human-readable rationale the evaluator attached to the decision. */
  reason?: string;
  /** Identifier of the rule that produced the decision, when known. */
  matched_rule_id?: string;
  /**
   * The judged subject in a form already safe to record (hostname, rule id,
   * executable basename). Callers must never pass command text, file
   * contents, or protected-tier paths — this field lands in audit metadata.
   */
  subject?: string;
  /** ISO-8601 stamp set by {@link policyDecisionEnvelope}. */
  decided_at: string;
  /** Evaluator-specific detail that travels with the decision. */
  metadata?: Record<string, unknown>;
}

export interface PolicyDecisionEnvelopeInput {
  policy_id: string;
  /**
   * The evaluator's own verdict literal — any string; normalized into
   * `verdict` via {@link normalizePolicyVerdict} and preserved verbatim
   * (whitespace included) in `raw_verdict`. Named `raw_verdict` so it cannot
   * be mistaken for the normalized `verdict` on the output envelope.
   */
  raw_verdict: string;
  reason?: string;
  matched_rule_id?: string;
  /**
   * The judged subject in a form already safe to record (hostname, rule id,
   * executable basename where the site already records it). Never pass
   * command text, file contents, or protected-tier paths — this field lands
   * verbatim in audit metadata.
   */
  subject?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Build the canonical envelope for one decision. Throws when `policy_id` or
 * `raw_verdict` is missing — those are programmer errors, not runtime data.
 * Callers on a non-throwable path (audit inside a deny branch) should use
 * {@link tryPolicyDecisionAuditFields}, which degrades to an envelope-less
 * record instead of suppressing the audit.
 */
export function policyDecisionEnvelope(input: PolicyDecisionEnvelopeInput): PolicyDecisionEnvelope {
  if (!input || typeof input.policy_id !== 'string' || input.policy_id.trim() === '') {
    throw new Error('[POLICY_DECISION_INVALID] policy_id must be a non-empty string');
  }
  if (typeof input.raw_verdict !== 'string' || input.raw_verdict.trim() === '') {
    throw new Error('[POLICY_DECISION_INVALID] raw_verdict must be a non-empty string');
  }
  return {
    policy_id: input.policy_id.trim(),
    verdict: normalizePolicyVerdict(input.raw_verdict),
    raw_verdict: input.raw_verdict,
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
    ...(input.matched_rule_id !== undefined ? { matched_rule_id: input.matched_rule_id } : {}),
    ...(input.subject !== undefined ? { subject: input.subject } : {}),
    decided_at: new Date().toISOString(),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
}

/**
 * Audit `result` literals — mirrors `AuditEntry['result']` in
 * audit-chain.ts. Kept as a local union so this module needs no import of
 * the audit sink (the sink sits above secure-io; see module header).
 *
 * Note the default projection is *lossy*: `require_approval` (held, not
 * refused) and `defer` (indeterminate) read as `denied`/`error` at the entry
 * level. Consumers that need the true decision must read
 * `metadata.policy_decision.verdict`, never the top-level `result` alone.
 */
export type PolicyAuditResult = 'allowed' | 'denied' | 'error' | 'completed' | 'failed';

const VERDICT_TO_AUDIT_RESULT: Readonly<Record<NormalizedPolicyVerdict, PolicyAuditResult>> = {
  allow: 'allowed',
  inform: 'completed',
  deny: 'denied',
  require_approval: 'denied',
  defer: 'error',
};

export interface PolicyDecisionAuditOptions {
  /**
   * Audit `action` label — intentionally stays site-specific; see module
   * header. Defaults to `'policy_decision'`.
   */
  action?: string;
  /**
   * Audit `result` override for legacy sites whose established literal
   * differs from the verdict projection (e.g. `'failed'`). Danger: this
   * forks the top-level "was it allowed?" answer away from the envelope's
   * `verdict` — prefer the default projection on new sites, and make any
   * consumer branch on `metadata.policy_decision.verdict`, not `result`.
   */
  result?: PolicyAuditResult;
  /**
   * Audit-level `reason` override when the record's top-level reason should
   * differ from the envelope's rationale. Defaults to `envelope.reason`.
   */
  reason?: string;
  /**
   * Site metadata merged into the record. The envelope always wins the
   * `policy_decision` slot — a caller-supplied `policy_decision` key is
   * overwritten (with a warning, since it signals a confused caller).
   */
  metadata?: Record<string, unknown>;
}

export interface PolicyDecisionAuditFields {
  action: string;
  result: PolicyAuditResult;
  reason?: string;
  metadata: Record<string, unknown>;
}

/**
 * Project an envelope into the fields of an `auditChain.record{,Deferrable}`
 * call. The caller merges `{ agentId, operation }` and chooses record vs
 * recordDeferrable.
 *
 * Supported write paths for `metadata.policy_decision`: this projection (or
 * its non-throwing variant {@link tryPolicyDecisionAuditFields}) for sites
 * that audit through action/result/reason, and {@link tryPolicyDecisionMetadata}
 * for sites whose audit shape is fixed and only embed the envelope. Every
 * supported path constructs through {@link policyDecisionEnvelope}; a payload
 * written any other way is unvalidated data the read side can only
 * shape-check, never trust (see isPolicyDecisionEnvelope).
 */
export function policyDecisionAuditFields(
  envelope: PolicyDecisionEnvelope,
  options: PolicyDecisionAuditOptions = {}
): PolicyDecisionAuditFields {
  if (options.metadata !== undefined && 'policy_decision' in options.metadata) {
    logger.warn(
      '[POLICY_DECISION] caller metadata carried policy_decision — overwritten by the envelope'
    );
  }
  const reason = options.reason ?? envelope.reason;
  return {
    action: options.action ?? 'policy_decision',
    result: options.result ?? VERDICT_TO_AUDIT_RESULT[envelope.verdict],
    ...(reason !== undefined ? { reason } : {}),
    metadata: { ...(options.metadata ?? {}), policy_decision: envelope },
  };
}

/**
 * Non-throwing variant: builds the envelope *and* projects it, returning an
 * envelope-less record when the input fails validation. Use on paths where
 * a malformed decision must never suppress the audit (deny branches, hook
 * adapters) — the failure is logged, and `options.reason` still reaches the
 * record so the denial rationale is not lost.
 */
export function tryPolicyDecisionAuditFields(
  input: PolicyDecisionEnvelopeInput,
  options: PolicyDecisionAuditOptions = {}
): PolicyDecisionAuditFields {
  try {
    return policyDecisionAuditFields(policyDecisionEnvelope(input), options);
  } catch (error) {
    logger.warn(
      `[POLICY_DECISION] envelope construction failed — auditing without envelope: ${error instanceof Error ? error.message : String(error)}`
    );
    const { metadata, ...rest } = options;
    const reason = rest.reason ?? input?.reason;
    const safeMetadata: Record<string, unknown> = { ...(metadata ?? {}) };
    if (Object.prototype.hasOwnProperty.call(safeMetadata, 'policy_decision')) {
      // The canonical key is reserved for factory-built envelopes. With no
      // envelope constructed, a caller-supplied value is unverifiable and
      // would be accepted by the read side as if it were real — strip it.
      delete safeMetadata.policy_decision;
      logger.warn(
        '[POLICY_DECISION] dropped caller-supplied metadata.policy_decision in envelope-less fallback — the canonical key is reserved for validated envelopes'
      );
    }
    return {
      action: rest.action ?? 'policy_decision',
      result: rest.result ?? 'error',
      ...(reason !== undefined ? { reason } : {}),
      metadata: safeMetadata,
    };
  }
}

/**
 * Non-throwing metadata-only variant for sites whose audit record shape is
 * already fixed (fixed action/result vocabulary, no top-level reason) and
 * only need the canonical `policy_decision` metadata key. Returns
 * `{ policy_decision }` on success, `undefined` — with the failure logged —
 * when the input fails validation, so a malformed decision degrades to a
 * legacy envelope-less record instead of suppressing the audit.
 */
export function tryPolicyDecisionMetadata(
  input: PolicyDecisionEnvelopeInput
): { policy_decision: PolicyDecisionEnvelope } | undefined {
  try {
    return { policy_decision: policyDecisionEnvelope(input) };
  } catch (error) {
    logger.warn(
      `[POLICY_DECISION] envelope construction failed — metadata embedding skipped: ${error instanceof Error ? error.message : String(error)}`
    );
    return undefined;
  }
}

/**
 * True when a parsed audit-metadata value carries a well-formed envelope —
 * the read-side counterpart for projections and reports that consume
 * `metadata.policy_decision` without trusting its shape. Shape validation
 * only: an envelope is plain data, so this cannot prove provenance — it
 * cannot distinguish an evaluator-produced decision from a hand-built one.
 * Provenance comes from the audit entry's hash chain and the trusted caller
 * that wrote it.
 */
export function isPolicyDecisionEnvelope(value: unknown): value is PolicyDecisionEnvelope {
  if (!isRecord(value)) return false;
  // Mirror the factory invariants: required fields are non-blank strings,
  // decided_at parses as a timestamp, verdict is a normalized literal, and
  // optional fields carry their declared types when present.
  if (typeof value.policy_id !== 'string' || value.policy_id.trim() === '') return false;
  if (typeof value.raw_verdict !== 'string' || value.raw_verdict.trim() === '') return false;
  if (typeof value.decided_at !== 'string' || Number.isNaN(Date.parse(value.decided_at))) {
    return false;
  }
  if (!NORMALIZED_POLICY_VERDICTS.includes(value.verdict as NormalizedPolicyVerdict)) return false;
  if (value.reason !== undefined && typeof value.reason !== 'string') return false;
  if (value.matched_rule_id !== undefined && typeof value.matched_rule_id !== 'string')
    return false;
  if (value.subject !== undefined && typeof value.subject !== 'string') return false;
  if (value.metadata !== undefined && !isRecord(value.metadata)) return false;
  return true;
}

/**
 * Read the embedded envelope out of an audit entry's metadata, if present.
 * Returns undefined for legacy entries recorded before the envelope existed
 * and for malformed payloads — never throws on stored data.
 */
export function policyDecisionFromAuditMetadata(
  metadata: unknown
): PolicyDecisionEnvelope | undefined {
  if (!isRecord(metadata)) return undefined;
  const candidate = metadata.policy_decision;
  if (candidate === undefined) return undefined;
  if (isPolicyDecisionEnvelope(candidate)) return candidate;
  logger.warn(
    '[POLICY_DECISION] metadata.policy_decision present but malformed — entry predates or bypasses policyDecisionEnvelope'
  );
  return undefined;
}
