---
record_id: mem-MSN-POLICY-DECISION-ENVELOPE-20261202-2026_12_02
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-POLICY-DECISION-ENVELOPE-20261202-2026_12_02
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-12-02T20:55:17.893Z
source_branch: devin/policy-decision-envelope
source_commit: 40b0a2fa240aa4d5298f4b7f7a34865b34a4c031
---

# Validate-and-copy for durable audit evidence

When audit evidence must survive hostile or exotic input, predicates alone cannot deliver data-controlled guarantees; validate while copying into a fresh plain object, snapshot before use, and keep read-side validation independent of evolving unversioned tables.

## Hint Scope

mission

## Trigger Phrases

- Validate-and-copy for durable audit evidence

## Content

### When this applies

Use this pattern when writing values into durable audit/evidence records that may originate from partially untrusted inputs (policy evaluator outputs, hook payloads, cross-process data).

### Pattern

1. **Validate-and-copy, never validate-then-use.** A boolean predicate plus a later copy admits a time-of-check/time-of-use gap: getters, proxies, and revoked proxies can change or throw between the check and the copy. Instead, walk the input once, copying only own enumerable string-keyed data properties into a fresh plain object, rejecting anything that fails validation during the walk.
2. **Snapshot inputs before use.** Factory functions must deep-copy their inputs up front; later mutation of the caller's object must not alter the emitted record.
3. **Reject exotic keys.** `__proto__` must be written as an own data property, never through assignment. Enumerable symbol keys and sparse-array holes must be handled explicitly.
4. **Read-side validation is own-data-descriptor validation.** Durable records are read across versions. Validate that expected fields are own data properties of the right shape; reject accessor properties, inherited fields, bigint payloads, callable toJSON, and custom prototypes on the read path.
5. **Do not couple durability to evolving tables.** A consistency check between a raw verdict and its normalized form must tolerate fail-safe-only degradation: unmapped verdicts may decay to the safe default (defer) but never to a more permissive one. Emit normalization diagnostics on the write path, not during validation, so old records do not become unreadable when the mapping table evolves.
6. **Fail closed on copy failure.** If snapshot/copy throws (revoked proxy, hostile getters), emit the safest degraded record rather than dropping the audit entry entirely — a missing audit row is worse than a degraded one.

### Evidence

Implemented and adversarially reviewed over 12 independent review rounds in MSN-POLICY-DECISION-ENVELOPE-20261202 (`libs/core/governance/policy-decision.ts`).

## Recommended References

- active/missions/public/MSN-POLICY-DECISION-ENVELOPE-20261202/evidence/REVIEW-execution-implement.md

## Evidence

- active/missions/public/MSN-POLICY-DECISION-ENVELOPE-20261202/evidence/REVIEW-execution-implement.md

## Artifacts
