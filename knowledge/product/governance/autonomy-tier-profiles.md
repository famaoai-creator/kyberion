---
title: 'Autonomy Tier Profiles — HOTL gate configuration (auto / notify / approve)'
tags: [governance, autonomy, hotl, approval, tier-profiles, configuration]
last_updated: 2026-12-02
runtime_stages: [execution]
---

# Autonomy Tier Profiles

Kyberion gates every governed action into one of three tiers. A **tier profile**
is governed data (`knowledge/product/governance/autonomy-tier-policy.json`,
schema `product/schemas/autonomy-tier-policy.schema.json`) that re-assigns
those tiers per deployment — it is the pre-configurable layer that lets an
operator decide, in advance and per industry, which actions may run
unattended.

| Tier      | Semantics                                                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto`    | Agent-closed loop: executes immediately; audit record only.                                                                                                                                                            |
| `notify`  | Bounded veto window: the request proceeds on its own once the delivery-confirmed window elapses (active-hours counted, silence = consent). A human objection vetoes it; an undelivered notice fails back to `approve`. |
| `approve` | Human gate: blocks until a person decides. The only true blocker left.                                                                                                                                                 |

## Selection

`KYBERION_AUTONOMY_PROFILE` env → `tenant_profiles[<slug>]` → `default_profile`.
The tenant slug comes from the payload (`tenant_slug` / `tenantSlug` /
`company_id`) on the intent axis and from the gate input on the action axis.
Unknown names degrade to "no profile" (base policy) with a warning; a missing
or unreadable file also resolves to "no profile" — the base policy is always
the strictest behavior either gate knows, so degrading to it is the
fail-closed direction. `KYBERION_AUTONOMY_TIER_POLICY_PATH` overrides the file
location.

## What a profile can change

- `approval_policy.rule_tiers`: per approval-policy rule id → `auto|notify|approve`.
- `autonomous_ops.removed_never_auto` / `added_never_auto`: adjust the
  never-auto class set.
- `autonomous_ops.relaxed_escalations`: escalation rules (`score`, `axis_max`,
  `never_auto`, `high_risk_path`, `requested`, `budget`) whose `approve`
  outcome the profile caps at `notify`. `irreversible` is not relaxable — it
  only requires `notify`, and a notify floor can never be lowered by a profile.
- `autonomous_ops.action_tiers`: forced tier per action id — never below the
  highest unrelaxed escalation fired for that call (including escalations like
  `irreversible` that fire inside the score band without raising it further).
- `notify_veto_window_minutes`: intent-level veto window (default 60, minimum
  5 — silence=consent must last long enough to be a real objection window).

A caller that asserts `requireApproval` (e.g. every admitted external operation)
requires that a _governed request exists_ — a `notify` veto-window request
satisfies it, so `notify` applies to those callers too. A request-less `auto`
verdict cannot satisfy the assertion and stays a human gate under
`requireApproval`. Human-required floors — a charter outside its envelope and
decision-rights escalations — block the veto path regardless of profile.

## What a profile can never change

`hard_gate` in the policy file is the maintainer floor — it is schema-required
so an overlay can never omit it, and no profile may demote it below `approve`:
secret/auth/vault/config-policy intent rules, all `fallback-dangerous-*`
patterns, and the `secret_mutation`, `cross_tenant`, `lower_tier_write`,
`policy_change` action classes. A rule pinned to any assurance level
(`min_assurance` or `dual_key_confirmation`) is un-demotable in code
regardless of `hard_gate` — a service decider cannot satisfy a human-
attestation requirement. Runtime floors are equally non-overridable: injection
suspicion, strict posture, `mandatoryApproval`, separation of duties, and
payload-hash binding always apply **after** the profile.

## Shipped profiles

- **`baseline`** — no overrides; reproduces the pre-profile (HITL) behavior.
  Pin it to restore blocking approvals or to run legacy-verdict tests.
- **`charter_first`** (default since 2026-12-02) — "don't ask every time"
  comes only from a signed accountability charter: an intent the active
  charter covers runs without a per-action approval, and outside a charter the
  base approval policy applies. No intent rule is demoted to `notify`, so
  silence never consents. Keeps `hotl_default`'s autonomous-ops adjustments
  (`dependency_major` / `external_publish` leave never_auto; score/axis_max/
  high_risk_path/budget escalations cap at `notify`). Rationale: a veto window
  executes without anyone having taken responsibility for the action, which
  contradicts the harness accountability kernel
  ([decision](../architecture/decisions/2026-12-02-harness-accountability-kernel.md)).
- **`hotl_default`** (opt-in only) — the autonomous-first profile: listed
  intent rules resolve `notify` (bounded veto, silence = consent),
  `dependency_major` / `external_publish` leave never_auto, and
  score/axis_max/high_risk_path/budget escalations cap at `notify`.
  `decision-rights-escalation` (spend, contracts, hiring, pricing…) stays
  `approve`. Select it deliberately with `KYBERION_AUTONOMY_PROFILE=hotl_default`
  or a `tenant_profiles` entry.
- **`financial_services`** — regulated preset: every enumerated rule and every
  escalation stays `approve`; never_auto restored in full. For a production
  release or customer-facing financial action, keep it gated — that is the
  configured stop.

## Audit & explainability

Every verdict annotates the profile: `ApprovalPolicyResolution.profileId` /
`profileTier` / `profileVetoWindowMinutes`, `AutonomousOpsGateResult.appliedProfile`,
relaxed escalations logged as `profile_relaxed:<rule>`, and gate audit events
carry `profileId`. A post-hoc review can always answer "why did this run
unattended" from the record alone.

## Integration notes

- Intent axis: `resolveApprovalPolicy` applies the tier between the base rule
  resolution and the runtime floors. `notify` keeps `requiresApproval=true`;
  `enforceApprovalGate` then creates a **veto-window request** (no
  `finalDecision: human_only`). On re-evaluation an elapsed window reads
  `allowed` — the gate evaluates, never decides — and `tickVetoWindows` (or a
  human) formally settles the record `approved` by `policy:veto-window`
  through the approval-store choke point.
- Action axis: `evaluateAutonomousOpsAction` applies adjustments to the
  effective policy before scoring/escalation; forced tiers respect the
  unrelaxed-escalation floor.
- A `veto_window` requestStatus is **suspendable/waitable** on the wait paths
  (pipeline suspension, `continueExternalOperationApproval`): the operation
  parks until the window settles, then resumes — it is not a terminal denial.
- Veto requests do not carry `accountability` (veto + `human_only` is a
  policy violation); the binding rides inside the window itself:
  `veto.payloadHash` + `veto.effectBinding` announce the exact payload the
  silence consents to, and a call with different content opens its own
  request — an elapsed or human-approved veto never covers edited content.
  Their expiry is computed to outlive the worst-case window (delivery at the
  grace deadline + the full active-minute window + margin), so a request can
  never lapse mid-window.
