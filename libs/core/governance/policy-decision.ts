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
 * Total `isRecord`: the real one calls `Array.isArray`, which throws a
 * TypeError for a *revoked* proxy — and revoked proxies are exactly the
 * input class the non-throwing audit-degradation paths exist to survive.
 * Every classification this module performs on caller-controlled data goes
 * through this wrapper, so an uninspectable value is simply "not a record"
 * instead of an exception escaping the fallback it was supposed to power.
 */
function safeIsRecord(value: unknown): value is Record<string, unknown> {
  try {
    return isRecord(value);
  } catch {
    return false;
  }
}

/**
 * Bounded warn-once logging. The logging policy bars per-event warnings on
 * repeatable factory/loop paths: a persistent typo or a confused caller must
 * not fill log streams. Each distinct key warns once per process; repeats
 * drop to debug. The key set is capped so distinct-key warnings (e.g. one
 * per unmapped verdict literal) cannot grow without bound either.
 */
const warnedKeys = new Set<string>();
const WARN_KEY_CAP = 64;
let warnCapNoticeEmitted = false;

function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) {
    logger.debug(message);
    return;
  }
  if (warnedKeys.size >= WARN_KEY_CAP) {
    if (!warnCapNoticeEmitted) {
      warnCapNoticeEmitted = true;
      logger.warn(
        '[POLICY_DECISION] distinct-warning cap reached — further warnings emitted at debug level'
      );
    }
    logger.debug(message);
    return;
  }
  warnedKeys.add(key);
  logger.warn(message);
}

/**
 * True when `value` can be faithfully projected to audit-serializable JSON
 * data. Implemented as validate-and-copy ({@link copyJsonData}) rather than
 * a pure predicate, because a predicate cannot deliver the data-controlled
 * guarantee: proxies are undetectable and accessor/index reads are
 * time-of-check/time-of-use vulnerable, so "validates now" proves nothing
 * about what `JSON.stringify` would read later. The copy is the contract —
 * see copyJsonData for the exact rules. Top-level `undefined` is not JSON
 * text and returns false. Never throws.
 */
export function isJsonSerializableData(value: unknown): boolean {
  if (value === undefined) return false;
  return copyJsonData(value) !== undefined;
}

/**
 * Validate `value` as audit-serializable JSON data AND return a plain-data
 * deep copy in a single pass; undefined when invalid. The copy is the point:
 * it contains only fresh plain objects/arrays and primitives captured once
 * through own data descriptors, so its serialized form is data-controlled
 * by construction — no proxy trap, accessor, `toJSON`, or mutation of the
 * original can influence what the audit chain later persists, and caller-side
 * mutation of the original after construction cannot reach the copy either.
 *
 * Exact projection semantics: the copied surface is the enumerable own
 * string-keyed data of plain objects plus array indices. Within that
 * surface — at any depth — class instances, bigint/symbol/function values,
 * non-finite numbers, cycles, accessor properties, enumerable symbol keys,
 * and enumerable non-index array properties are rejected (the last three
 * because stringify would silently drop them, and losing caller data in
 * audit evidence is a defect, not a projection). Non-enumerable properties
 * are neither copied nor inspected — they are outside the serialized
 * projection — so a non-enumerable function-valued property (even one
 * named `toJSON`) is harmless and ignored rather than rejected. Note the
 * copy is deliberately SAFER than the source serialization, not identical
 * to it: raw stringify would invoke even an inherited or non-enumerable
 * callable `toJSON`, while no source `toJSON` is ever carried into or
 * invoked through the copy. `undefined` object values and array elements
 * are tolerated (stringify drops/nulls those positions). Array indices
 * are read through descriptors only, and accessors are never invoked —
 * they reject, since copying a computed value would freeze a lie of a
 * different kind. Shared references that do not form a cycle copy as
 * duplicates, matching their serialized form. Never throws for exotic
 * input — inspection failures are simply invalid data.
 */
export function copyJsonData(value: unknown): unknown | undefined {
  try {
    return copyJsonDataInner(value, new Set());
  } catch {
    return undefined;
  }
}

/** Internal control-flow marker — never crosses the module boundary. */
class NotJsonData extends Error {}

function isCanonicalArrayIndex(key: string): boolean {
  if (!/^(0|[1-9]\d*)$/.test(key)) return false;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n < 4294967295;
}

/**
 * Stringify silently drops symbol-keyed properties, so accepting them would
 * lose caller data in audit evidence — the same defect the named-array-
 * property rule exists to prevent. Enumerable symbol keys reject; inspection
 * failures on exotic input surface as invalid data through the caller's
 * try/catch, never as a thrown escape.
 */
function rejectEnumerableSymbols(value: unknown): void {
  for (const sym of Object.getOwnPropertySymbols(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, sym)) {
      throw new NotJsonData();
    }
  }
}

function copyJsonDataInner(value: unknown, seen: Set<unknown>): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') {
    if (!Number.isFinite(value as number)) throw new NotJsonData();
    return value;
  }
  if (t !== 'object') throw new NotJsonData();
  if (seen.has(value)) throw new NotJsonData();
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Array.prototype && proto !== null) throw new NotJsonData();
      const arr = value as unknown[];
      // Enumerable non-index keys would be silently dropped by stringify —
      // reject rather than lose caller data in audit evidence. Symbol keys
      // are likewise dropped by stringify, so enumerable ones reject too.
      for (const key of Object.keys(arr)) {
        if (!isCanonicalArrayIndex(key)) throw new NotJsonData();
      }
      rejectEnumerableSymbols(arr);
      // Captured once: the length of exotic input may shift or lie, and the
      // copy must preserve the original shape — trailing holes serialize as
      // null in the source, so they must exist (as holes) in the copy too.
      const length = arr.length;
      if (!Number.isInteger(length) || length < 0 || length > 4294967295) {
        throw new NotJsonData();
      }
      const copy: unknown[] = [];
      for (let i = 0; i < length; i += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(arr, String(i));
        if (!descriptor) continue; // hole — stays a hole, serializes as null
        if (!('value' in descriptor)) throw new NotJsonData();
        copy[i] = copyJsonDataInner(descriptor.value, seen);
      }
      copy.length = length;
      return copy;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new NotJsonData();
    rejectEnumerableSymbols(value);
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if (!('value' in descriptor)) throw new NotJsonData();
      // defineProperty, not assignment — '__proto__' must copy as data.
      Object.defineProperty(copy, key, {
        value: copyJsonDataInner(descriptor.value, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    seen.delete(value);
  }
}

/**
 * Defensive own-data copy of caller metadata for audit use. Accessors are
 * never invoked (getter bodies are code, not data, and can throw or carry
 * side effects); function values and the `toJSON` key are dropped because
 * neither is audit data — an own `toJSON` would otherwise control what
 * JSON.stringify persists. Returns undefined when the copy itself cannot be
 * performed; callers treat that as unrecoverable metadata and continue with
 * an empty object so the audit record is never suppressed.
 */
function copyAuditMetadata(source: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
      if (key === 'toJSON') continue;
      const descriptor = Object.getOwnPropertyDescriptor(source, key);
      if (!descriptor || !('value' in descriptor)) continue;
      if (typeof descriptor.value === 'function') continue;
      // defineProperty, not assignment: plain assignment to '__proto__' would
      // invoke the inherited setter and either drop a legitimate data key or
      // mutate the copy's prototype — after which later keys could hit
      // inherited accessors, breaking the never-invoke-accessors guarantee.
      Object.defineProperty(out, key, {
        value: descriptor.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } catch {
    return undefined;
  }
}

/**
 * Warning-safe error detail: only the factory's own static validation
 * messages (all prefixed POLICY_DECISION_INVALID) may be echoed — arbitrary
 * caught messages can come from throwing getters on hostile input and are
 * caller-controlled text, so they must not land in logs verbatim.
 */
function safeErrorDetail(error: unknown): string {
  // Total by construction: even reading .message off an exotic error object
  // can throw, and this helper exists precisely for hostile-input paths.
  // The prefix whitelist is not a security boundary — a deliberate caller
  // can write anything to their own audit log — it exists so *accidental*
  // interpolation of sensitive payloads into thrown messages never reaches
  // the log through this module.
  try {
    if (!(error instanceof Error)) return 'input validation failed';
    // Capture once: even .message can be an accessor on an Error subclass,
    // and re-reading it could throw or return different text mid-check.
    const message = error.message;
    if (
      typeof message === 'string' &&
      message.startsWith('[POLICY_DECISION_INVALID]') &&
      // The bound must cover the factory's own longest static message
      // (currently ~201 chars) or legitimate validation failures degrade to
      // the generic detail. The prefix check is what actually restricts
      // echoing to factory-raised messages; warnOnce bounds log volume
      // independently, so a slightly larger cap weakens nothing.
      message.length < 256
    ) {
      return message;
    }
  } catch {
    // fall through to the generic detail
  }
  return 'input validation failed';
}

/**
 * Descriptor-safe read of a reason string off input that may be exotic:
 * accessor properties are never invoked (this runs on paths that exist
 * because plain validation already failed — re-invoking a throwing getter
 * here would break the non-throwing contract the fallback exists for).
 */
function safeInputReason(input: unknown): string | undefined {
  try {
    if (!safeIsRecord(input)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(input, 'reason');
    if (!descriptor || !('value' in descriptor)) return undefined;
    return typeof descriptor.value === 'string' ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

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
export const VERDICT_NORMALIZATION: Readonly<Partial<Record<string, NormalizedPolicyVerdict>>> =
  Object.freeze({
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
  });

/**
 * Normalize a domain-specific verdict literal. Matching is exact after
 * lowercase+trim; anything unmapped returns `defer` and raises a bounded
 * warn-once diagnostic (first occurrence per distinct literal; repeats and
 * post-cap occurrences at debug) so a typo'd or novel literal surfaces as a
 * mapping-table gap instead of silently degrading.
 */
/**
 * The lookup half of normalization, without the producer-side diagnostic.
 * Read-side validation uses this: merely scanning stored envelopes must not
 * emit construction warnings or consume the bounded warn-once budget — the
 * exact historical shape the lenient-defer rule preserves (unmapped at
 * decision time) would otherwise warn on every read.
 */
function normalizeVerdictQuiet(rawVerdict: unknown): NormalizedPolicyVerdict {
  if (typeof rawVerdict !== 'string') return 'defer';
  const key = rawVerdict.trim().toLowerCase();
  // Own-property lookup only — a plain-object table inherits Object.prototype,
  // so 'constructor'/'toString'/'__proto__' would otherwise "map" to inherited
  // members and escape the unmapped-literal degradation path entirely.
  const mapped = Object.prototype.hasOwnProperty.call(VERDICT_NORMALIZATION, key)
    ? VERDICT_NORMALIZATION[key]
    : undefined;
  return mapped ?? 'defer';
}

export function normalizePolicyVerdict(rawVerdict: unknown): NormalizedPolicyVerdict {
  const normalized = normalizeVerdictQuiet(rawVerdict);
  if (typeof rawVerdict !== 'string') return normalized;
  const key = rawVerdict.trim().toLowerCase();
  const mapped = Object.prototype.hasOwnProperty.call(VERDICT_NORMALIZATION, key)
    ? VERDICT_NORMALIZATION[key]
    : undefined;
  if (mapped === undefined && key !== '') {
    const echo = rawVerdict.length > 80 ? `${rawVerdict.slice(0, 80)}…` : rawVerdict;
    warnOnce(
      `unmapped:${key.slice(0, 80)}`,
      `[POLICY_DECISION] unmapped verdict literal ${JSON.stringify(echo)} — normalizing to 'defer' | next: add it to VERDICT_NORMALIZATION if it is a real gating verdict`
    );
  }
  return normalized;
}

/**
 * The canonical shape every policy evaluator's decision is reported as.
 * Pure data — constructing one writes nothing to any store; the only
 * observable side effect is a bounded warn-once diagnostic when the raw
 * verdict literal is unmapped (see normalizePolicyVerdict).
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
  /**
   * Evaluator-specific detail traveling with the decision. Must be
   * audit-serializable JSON data per {@link copyJsonData} — construction
   * rejects cycles, bigint/function values, non-finite numbers, accessor
   * properties, enumerable symbol keys, named array properties, class
   * instances, and nonstandard prototypes; a function-valued enumerable
   * `toJSON` rejects as a function value, while a data-valued `toJSON`
   * key copies as ordinary inert data. Serializability is not
   * sensitivity: like `reason`, values must already be safe to record —
   * never secrets, command text, file contents, or protected-tier paths.
   */
  metadata?: Record<string, unknown>;
}

/**
 * Build the canonical envelope for one decision. Throws when `policy_id` or
 * `raw_verdict` is missing/blank, when an optional field carries the wrong
 * type, when a declared input field is accessor-backed or cannot be
 * inspected (input is a plain-data contract), or when `metadata` fails the
 * audit-serializability contract — those are programmer errors, not runtime
 * data.
 * Callers on a non-throwable path (audit inside a deny branch) should use
 * {@link tryPolicyDecisionAuditFields}, which degrades to an envelope-less
 * record instead of suppressing the audit.
 */
export function policyDecisionEnvelope(input: PolicyDecisionEnvelopeInput): PolicyDecisionEnvelope {
  // Snapshot every field exactly once, through own-data descriptors, before
  // any validation. Reading input properties again after validation would
  // make emission depend on whatever an accessor returns the *second* time —
  // validate-then-emit disagreement — and accessor-backed input is not plain
  // data in the first place, so it is rejected rather than invoked.
  const snap = snapshotInputData(input);
  if (typeof snap.policy_id !== 'string' || snap.policy_id.trim() === '') {
    throw new Error('[POLICY_DECISION_INVALID] policy_id must be a non-empty string');
  }
  if (typeof snap.raw_verdict !== 'string' || snap.raw_verdict.trim() === '') {
    throw new Error('[POLICY_DECISION_INVALID] raw_verdict must be a non-empty string');
  }
  // Optional fields are validated so the write side never emits an envelope
  // the read side would reject — the round-trip invariant is what makes
  // `metadata.policy_decision.verdict` safe to branch on.
  for (const field of ['reason', 'matched_rule_id', 'subject'] as const) {
    if (snap[field] !== undefined && typeof snap[field] !== 'string') {
      throw new Error(`[POLICY_DECISION_INVALID] ${field} must be a string when present`);
    }
  }
  let metadataCopy: unknown;
  if (snap.metadata !== undefined) {
    if (!safeIsRecord(snap.metadata)) {
      throw new Error('[POLICY_DECISION_INVALID] metadata must be a plain object when present');
    }
    // Validate-and-copy: the envelope embeds the plain-data projection, so
    // neither exotic input nor post-construction caller mutation can reach
    // what the audit chain persists.
    metadataCopy = copyJsonData(snap.metadata);
    if (metadataCopy === undefined) {
      throw new Error(
        '[POLICY_DECISION_INVALID] metadata must be audit-serializable JSON data (no cycles, bigint, functions, non-finite numbers, accessors, class instances, enumerable symbol keys, or named array properties)'
      );
    }
  }
  return {
    policy_id: (snap.policy_id as string).trim(),
    verdict: normalizePolicyVerdict(snap.raw_verdict),
    raw_verdict: snap.raw_verdict as string,
    ...(snap.reason !== undefined ? { reason: snap.reason as string } : {}),
    ...(snap.matched_rule_id !== undefined
      ? { matched_rule_id: snap.matched_rule_id as string }
      : {}),
    ...(snap.subject !== undefined ? { subject: snap.subject as string } : {}),
    decided_at: new Date().toISOString(),
    ...(metadataCopy !== undefined ? { metadata: metadataCopy as Record<string, unknown> } : {}),
  };
}

const INPUT_FIELDS = [
  'policy_id',
  'raw_verdict',
  'reason',
  'matched_rule_id',
  'subject',
  'metadata',
] as const;

/**
 * Capture the declared input fields exactly once each. Accessor-backed
 * fields are never invoked — input is a data contract, so accessors fail
 * construction — and unknown extra fields are ignored. Inspection failure
 * fails closed: a field that cannot even be inspected means the input is
 * not known to be plain data, and silently dropping it would hide that
 * programmer error behind a valid-looking partial envelope. A non-object
 * input yields an empty snapshot, which then fails validation in the
 * factory.
 */
function snapshotInputData(input: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!safeIsRecord(input)) return out;
  for (const field of INPUT_FIELDS) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(input, field);
    } catch {
      throw new Error(
        `[POLICY_DECISION_INVALID] input must be inspectable plain data — field '${field}' cannot be inspected`
      );
    }
    if (!descriptor) continue;
    if (!('value' in descriptor)) {
      throw new Error(
        `[POLICY_DECISION_INVALID] input must be plain data — field '${field}' is accessor-backed`
      );
    }
    out[field] = descriptor.value;
  }
  return out;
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
   * overwritten (with a bounded warn-once diagnostic, since it signals a
   * confused caller). Copied defensively but *shallowly*, top level only:
   * accessors are never invoked and function values/`toJSON` are dropped,
   * since neither is audit data. Nested values are copied as-is — their
   * serializability stays governed by the pre-existing audit-chain contract
   * on any metadata, which this module does not revalidate.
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
  // Validate-and-copy the envelope itself: TypeScript structural typing
  // means callers can hand-build a payload the factory never produced —
  // inconsistent verdicts, active metadata — and the canonical slot must
  // only carry what the read side accepts. Factory output passes trivially;
  // anything else must prove itself. The embedded copy is inert regardless
  // of what the caller handed in.
  const envelopeCopy = copyJsonData(envelope);
  if (envelopeCopy === undefined || !isPolicyDecisionEnvelope(envelopeCopy)) {
    throw new Error(
      '[POLICY_DECISION_INVALID] envelope fails read-side validation — construct through policyDecisionEnvelope'
    );
  }
  if (
    options.action !== undefined &&
    (typeof options.action !== 'string' || options.action.trim() === '')
  ) {
    throw new Error('[POLICY_DECISION_INVALID] options.action must be a non-empty string');
  }
  if (options.reason !== undefined && typeof options.reason !== 'string') {
    throw new Error('[POLICY_DECISION_INVALID] options.reason must be a string');
  }
  if (
    options.result !== undefined &&
    !['allowed', 'denied', 'error', 'completed', 'failed'].includes(options.result)
  ) {
    throw new Error('[POLICY_DECISION_INVALID] options.result must be a PolicyAuditResult literal');
  }
  const reason = options.reason ?? envelopeCopy.reason;
  // Copy first, probe second: presence is detected on the copied plain
  // object, never the original — probing exotic metadata (a revoked proxy
  // throws even for hasOwnProperty) must not cost a valid decision its
  // envelope in the non-throwing variant's catch path.
  const siteMetadata = copyAuditMetadata(options.metadata ?? {});
  let callerHadDecisionKey =
    siteMetadata !== undefined &&
    Object.prototype.hasOwnProperty.call(siteMetadata, 'policy_decision');
  if (!callerHadDecisionKey && options.metadata !== undefined) {
    // Best-effort diagnostic probe on the original: forms the copy drops
    // (function values, accessors, non-enumerable keys) still signal a
    // confused caller. Strictly after the copy and inside try — this probe
    // exists for the warning only and must never cost the envelope.
    try {
      callerHadDecisionKey = Object.prototype.hasOwnProperty.call(
        options.metadata,
        'policy_decision'
      );
    } catch {
      // Diagnostic best-effort only — exotic metadata simply yields no warning.
    }
  }
  if (callerHadDecisionKey) {
    warnOnce(
      'metadata-overwrite',
      '[POLICY_DECISION] caller metadata carried policy_decision — overwritten by the envelope | next: drop the key; the canonical slot is written by the projection only'
    );
  }
  return {
    action: options.action ?? 'policy_decision',
    result: options.result ?? VERDICT_TO_AUDIT_RESULT[envelopeCopy.verdict],
    ...(reason !== undefined ? { reason } : {}),
    metadata: { ...(siteMetadata ?? {}), policy_decision: envelopeCopy },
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
  // Snapshot the declared option fields exactly once, up front. Both the
  // happy path and the fallback consume only the snapshot, so exotic options
  // (accessor-backed fields, proxies with throwing traps) cannot throw out
  // of the fallback — the contract this variant exists for. Accessor-backed
  // scalar options are treated as absent: the fallback must not fail, and
  // options are conveniences, not evidence.
  const snapOptions = snapshotOptionsData(options);
  try {
    return policyDecisionAuditFields(policyDecisionEnvelope(input), snapOptions);
  } catch (error) {
    warnOnce(
      'construction-failed-audit',
      `[POLICY_DECISION] envelope construction failed — auditing without envelope | evidence: ${safeErrorDetail(error)}`
    );
    const reason = snapOptions.reason ?? safeInputReason(input);
    // Defensive copy: accessors/getters are never invoked and function
    // values are dropped, and no input-code exception escapes this
    // fallback. Proxy inspection traps (ownKeys/getOwnPropertyDescriptor)
    // may still run — proxies are undetectable — but their throws are
    // contained. The copy is shallow (see copyAuditMetadata), so nested
    // objects are shared by reference under that documented contract; the
    // guarantee here is totality, not deep isolation. The canonical key is
    // reserved for factory-built envelopes — a caller-supplied value in a
    // record with no validated envelope would be shape-accepted by the read
    // side as if real, so it never survives the copy. Presence is detected
    // on the copied plain object — probing the original exotic metadata
    // could itself throw.
    const safeMetadata =
      copyAuditMetadata(safeIsRecord(snapOptions.metadata) ? snapOptions.metadata : {}) ?? {};
    let hadDecisionKey = Object.prototype.hasOwnProperty.call(safeMetadata, 'policy_decision');
    if (!hadDecisionKey && snapOptions.metadata !== undefined) {
      // Best-effort diagnostic probe on the original — forms the copy drops
      // (function values, accessors, non-enumerable keys) still signal a
      // confused caller. Strictly after the copy, inside try: the probe is
      // for the warning only and must never throw out of this fallback.
      try {
        hadDecisionKey = Object.prototype.hasOwnProperty.call(
          snapOptions.metadata,
          'policy_decision'
        );
      } catch {
        // Diagnostic best-effort only.
      }
    }
    delete safeMetadata.policy_decision;
    if (hadDecisionKey) {
      warnOnce(
        'metadata-strip-fallback',
        '[POLICY_DECISION] dropped caller-supplied metadata.policy_decision in envelope-less fallback — the canonical key is reserved for validated envelopes'
      );
    }
    return {
      action: snapOptions.action ?? 'policy_decision',
      result: snapOptions.result ?? 'error',
      ...(reason !== undefined ? { reason } : {}),
      metadata: safeMetadata,
    };
  }
}

const OPTION_FIELDS = ['action', 'result', 'reason', 'metadata'] as const;

/**
 * Capture the declared audit-option fields exactly once through own-data
 * descriptors. Accessor-backed fields are treated as absent rather than
 * invoked — unlike envelope input, options carry no evidence, and the
 * non-throwing fallback contract outranks strictness here. Fields that
 * cannot even be inspected are likewise treated as absent.
 */
function snapshotOptionsData(options: unknown): PolicyDecisionAuditOptions {
  const out: Record<string, unknown> = {};
  if (!safeIsRecord(options)) return out;
  for (const field of OPTION_FIELDS) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(options, field);
    } catch {
      continue;
    }
    if (!descriptor || !('value' in descriptor)) continue;
    // Sanitize scalars at capture: the non-throwing variant exists to
    // preserve the audit, so invalid-typed convenience options degrade to
    // their defaults instead of throwing the envelope away inside the
    // validated projection. metadata passes through as captured — the
    // defensive copy downstream is what makes it safe.
    const value = descriptor.value;
    if (field === 'action' && (typeof value !== 'string' || value.trim() === '')) continue;
    if (field === 'reason' && typeof value !== 'string') continue;
    if (
      field === 'result' &&
      (typeof value !== 'string' ||
        !['allowed', 'denied', 'error', 'completed', 'failed'].includes(value))
    ) {
      continue;
    }
    out[field] = value;
  }
  return out as PolicyDecisionAuditOptions;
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
    warnOnce(
      'construction-failed-metadata',
      `[POLICY_DECISION] envelope construction failed — metadata embedding skipped | evidence: ${safeErrorDetail(error)}`
    );
    return undefined;
  }
}

/**
 * True when `value` is exactly the canonical form `new Date().toISOString()`
 * produces — verified by round-trip equality so acceptance does not depend
 * on the host's lenient Date.parse (which recognizes non-ISO strings).
 */
function isCanonicalIsoTimestamp(value: string): boolean {
  const time = Date.parse(value);
  if (Number.isNaN(time)) return false;
  return new Date(time).toISOString() === value;
}

/**
 * True when a parsed audit-metadata value carries a well-formed envelope —
 * the read-side counterpart for projections and reports that consume
 * `metadata.policy_decision` without trusting its shape. Shape validation
 * only: an envelope is plain data, so this cannot prove provenance — it
 * cannot distinguish an evaluator-produced decision from a hand-built one.
 * Provenance comes from the audit entry's hash chain and the trusted caller
 * that wrote it.
 *
 * Certification scope: the checked surface is the serialized projection —
 * known fields as own enumerable data, plain prototype, metadata deep-valid
 * as copyable JSON. Unknown keys are tolerated unchecked for
 * forward-compatibility, so this predicate alone does not certify INERTNESS
 * of untrusted in-memory objects (an unknown key could carry a callable
 * toJSON). Consumers of untrusted in-memory input should use
 * {@link policyDecisionFromAuditMetadata}, which validates AND returns an
 * inert plain-data copy; consumers of JSON-parsed stored data — where no
 * active shapes can exist — may use either.
 */
export function isPolicyDecisionEnvelope(value: unknown): value is PolicyDecisionEnvelope {
  if (!safeIsRecord(value)) return false;
  // Plain-data prototypes only. A custom prototype can carry an inherited
  // callable toJSON — which JSON.stringify invokes even though no own
  // property reveals it — so accepting one would certify an object whose
  // serialization is attacker-controlled. Inspection failure is exotic
  // input, hence not an envelope.
  try {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
  } catch {
    return false;
  }
  // Snapshot the known fields through own-data descriptors — never `.`
  // access. Direct reads could throw out of this documented-non-throwing
  // validator on exotic input (accessor or proxy traps), and inherited
  // values are never factory output: Object.create(valid) carries every
  // field through its prototype yet serializes to {}, so accepting it
  // would validate something that is not a serializable envelope at all.
  // Accessor-backed, non-enumerable, or uninspectable known fields reject
  // as malformed — the factory emits only enumerable own data properties.
  // Unknown extra keys are tolerated for forward-compatibility: a consumer
  // on an older build must still accept envelopes written by a newer one.
  const fields = new Map<string, unknown>();
  for (const field of ENVELOPE_FIELDS) {
    const read = readOwnDataField(value, field);
    if (read.kind === 'exotic') return false;
    if (read.kind === 'data') {
      // The factory omits absent optionals rather than emitting undefined,
      // and JSON cannot encode undefined either — an own key explicitly
      // present as undefined is never factory output.
      if (read.value === undefined) return false;
      fields.set(field, read.value);
    }
  }
  // Mirror the factory invariants for scalar fields: required fields are
  // non-blank strings in their canonical stored form (the factory trims
  // policy_id), decided_at is a canonical ISO-8601 timestamp — verified by
  // round-trip rather than implementation-lenient Date.parse — verdict is
  // the exact normalization of raw_verdict (the factory derives it, so any
  // other combination is not factory output), and optional fields carry
  // their declared types when present. raw_verdict is preserved verbatim
  // by the factory (whitespace included), so only non-blankness is checked.
  const policyId = fields.get('policy_id');
  if (typeof policyId !== 'string' || policyId.trim() === '' || policyId !== policyId.trim()) {
    return false;
  }
  const rawVerdict = fields.get('raw_verdict');
  if (typeof rawVerdict !== 'string' || rawVerdict.trim() === '') return false;
  const decidedAt = fields.get('decided_at');
  if (typeof decidedAt !== 'string' || !isCanonicalIsoTimestamp(decidedAt)) return false;
  const verdict = fields.get('verdict');
  if (!NORMALIZED_POLICY_VERDICTS.includes(verdict as NormalizedPolicyVerdict)) return false;
  // Consistency: verdict is what normalization of raw_verdict produces —
  // with one deliberate durability exception. Audit records outlive the
  // normalization table: a literal unmapped at decision time degrades to
  // 'defer', and the unmapped-literal diagnostic explicitly tells operators
  // to add real verdicts to the table — so requiring exact equality with
  // the CURRENT table would invalidate legitimate historical envelopes
  // every time the table evolves. 'defer' is therefore accepted for any
  // raw verdict. This leniency is fail-safe: 'defer' carries no authority
  // a consumer can act on, so admitting it can never upgrade what a
  // decision allows. The dangerous direction — a verdict claiming more
  // than the raw verdict produces, like verdict 'allow' over raw 'deny'
  // — still rejects.
  if (verdict !== 'defer' && verdict !== normalizeVerdictQuiet(rawVerdict)) return false;
  for (const field of ['reason', 'matched_rule_id', 'subject'] as const) {
    const v = fields.get(field);
    if (v !== undefined && typeof v !== 'string') return false;
  }
  const metadata = fields.get('metadata');
  if (metadata !== undefined) {
    if (!safeIsRecord(metadata)) return false;
    // Deep parity with the write side: the factory embeds only the
    // validate-and-copy projection, so anything copyJsonData rejects —
    // bigint, functions, cycles, accessors, class instances, enumerable
    // symbol keys, named array properties — is not factory output either.
    if (copyJsonData(metadata) === undefined) return false;
  }
  return true;
}

const ENVELOPE_FIELDS = [
  'policy_id',
  'verdict',
  'raw_verdict',
  'reason',
  'matched_rule_id',
  'subject',
  'decided_at',
  'metadata',
] as const;

type OwnDataFieldRead = { kind: 'absent' } | { kind: 'exotic' } | { kind: 'data'; value: unknown };

/**
 * Read one field exactly once through its own-property descriptor. Reports
 * 'exotic' when the field is accessor-backed, non-enumerable, or cannot
 * even be inspected (revoked proxy) — none of those are plain serialized
 * data, so callers treat them as malformed rather than invoking anything.
 */
function readOwnDataField(value: object, field: string): OwnDataFieldRead {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value, field);
  } catch {
    return { kind: 'exotic' };
  }
  if (!descriptor) return { kind: 'absent' };
  if (!('value' in descriptor) || !descriptor.enumerable) return { kind: 'exotic' };
  return { kind: 'data', value: descriptor.value };
}

/**
 * Read the embedded envelope out of an audit entry's metadata, if present.
 * Returns undefined for legacy entries recorded before the envelope existed
 * and for malformed payloads — never throws on stored data.
 */
export function policyDecisionFromAuditMetadata(
  metadata: unknown
): PolicyDecisionEnvelope | undefined {
  if (!safeIsRecord(metadata)) return undefined;
  // Own data only — an in-memory object could inherit a policy_decision
  // from its prototype or produce one through an accessor; persisted JSON
  // cannot encode either, so neither is a real recorded envelope. The
  // descriptor read also keeps accessor/proxy traps from throwing out of
  // this documented-non-throwing reader.
  const read = readOwnDataField(metadata, 'policy_decision');
  if (read.kind === 'absent') return undefined;
  if (read.kind === 'data' && read.value === undefined) return undefined;
  if (read.kind === 'data') {
    // Validate-and-project, mirroring the write side's design: consumers
    // receive the inert plain-data copy, never the original object, so no
    // active element of exotic in-memory input (a callable toJSON under an
    // unknown key, an accessor-bearing future field) can reach what
    // consumers later serialize. Persisted JSON input copies identically,
    // and unknown forward-compatible keys survive as long as they are
    // ordinary JSON data — exactly what future envelope versions will emit.
    // Shapes copyJsonData rejects (functions, bigint, cycles, accessors,
    // nonstandard prototypes) cannot exist in persisted JSON, so rejecting
    // them here costs nothing legitimate.
    const copy = copyJsonData(read.value);
    if (copy !== undefined && isPolicyDecisionEnvelope(copy)) {
      return copy as PolicyDecisionEnvelope;
    }
  }
  warnOnce(
    'malformed-stored-envelope',
    '[POLICY_DECISION] metadata.policy_decision present but malformed — entry predates or bypasses policyDecisionEnvelope | next: inspect the entry producer; repeated occurrences logged at debug level'
  );
  return undefined;
}
