---
title: Organization Work Loop
category: Architecture
tags: [architecture, organization, intent, outcome, execution, evidence, learning]
importance: 10
author: Ecosystem Architect
last_updated: 2026-11-12
kind: evergreen
concepts:
  [organization-work-loop, mission, work-item, outcome, artifact, evidence, delivery, result]
---

# Organization Work Loop

## 1. Purpose

Kyberion should be understood as an engine for the organization work loop.

Its thesis is:

> Kyberion turns organizational intent into governed execution, evidence, and reusable memory.

This is the parent model above conversational UX, missions, actuators, approvals, artifacts, and memory promotion.

## 2. Core Loop

The full work loop is:

```text
Intent
-> Context
-> Resolution
-> Outcome Design
-> Runtime Design
-> Teaming
-> Authority
-> Execution
-> Accounting
-> Learning
```

This is the generalized model for how organizations convert goals into governed work.
It is a conceptual ordering, not a linear script: scope, authority and outcome checks recur at every consequential transition. Teaming proposes a capable executor; it never grants permission.

### 2.1 One model, several projections

| Projection                                                            | Meaning within the same work loop                                       | Canonical owner                  |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------- |
| User: Intent → Plan → Result                                          | Ask, answer necessary questions, inspect results and request changes    | docs/USER_EXPERIENCE_CONTRACT.md |
| Intent: receive → clarify → retain → execute → verify → learn         | Preserve intent and evidence throughout; retention is continuous        | docs/INTENT_LOOP_CONCEPT.md      |
| Enterprise: Intent → Resolve → Approve → Execute → Account → Learn    | Company-scale control; Approve means evaluate authority, not always ask | enterprise-operating-kernel.md   |
| Agent lifecycle: onboarding/recovery → alignment → execution → review | Session entry and governed mission lifecycle                            | AGENTS.md and phase protocols    |
| Memory: Execute → Capture → Assess → Distill → Promote → Reuse        | Accounting/Learning returns to the next Context and Resolution          | corporate-memory-loop.md         |

These are not competing state machines. Existing WorkItems, mission state, approval-store, execution receipts and memory-promotion records retain their ownership. Link them rather than adding another loop ledger. Historical comparisons in older concept documents are not current readiness evidence.

The monthly-close feedback rehearsal links the original run, effective rule revision, and immutable evidence reference to two proposals with different effects. Continuous Operations evaluates a current-case response for Dot. Process review replay evaluates a future rule change against the same labeled cases and binds the case set to the proposal identity. Follow-up measurement requires the same scope, a new run, and separate trusted approval and application readbacks for the proposed revision. The read-only ontology view resolves those records and the received knowledge usage record with their scoped evidence revisions. Catalog review and Charter admission remain the existing points of authority.

Run the rehearsal with `node --import ./scripts/ts-loader.mjs scripts/eval/work-loop-feedback.ts` after building core. Use `--json` for exact evidence references. The CLI exercises synthetic approval and application records and the Dot settlement and Continuous Operations evaluators. Run `pnpm exec vitest run scripts/eval/work-loop-feedback-knowledge.test.ts` to exercise the same observation through the real candidate, promotion, delivery and usage paths in isolated fixtures. [Implementation plan](../../../docs/developer/improvement-plans-2026-11/MEMORY_LOOP_CLOSURE_PLAN_2026-11-10.ja.md#実行結果から次の手順を改善する計画2026-12-01).

### 2.2 Shared judgment envelope, distinct decisions

Retain original intent, success criterion, work identity/revision, canonical context, evidence, policy/approval references, proposed effect, accountable owner and verification requirement. Reuse existing typed contracts; this is not a new all-purpose decision store.

Common decision axes:

1. **Meaning and scope:** Is the outcome clear, and does tenant → organization → project → mission → task context survive? Tier is separate.
2. **Authority:** Is this exact effect permitted now by policy and still-valid approval?
3. **Capability and delegation:** Which eligible executor can produce the result within the same or narrower authority, budget and data boundary?
4. **Risk and uncertainty:** Is evidence or outcome-changing clarification missing, or must an authorized human decide? Confidence and trust scores are evidence, never grants.
5. **Verification and continuity:** What proves the effect occurred, and what can safely resume?
6. **Learning applicability:** Is a lesson supported, reviewed as required, and usable in this scope and snapshot?

Clarification supplies intent; approval permits an effect; delegation assigns responsibility; verification accepts evidence; promotion makes reviewed knowledge eligible for retrieval. Do not collapse these into one approve/reject flag. Models recommend; deterministic contracts and authority boundaries enforce. Another model or learned shortcut cannot override denied permission.

Decision sophistication can evolve behind its existing seam. Consumers depend on validated outputs and these invariants, not on a provider or score formula.

## 3. Layer Model

### User Layer

This is the human-facing interaction model:

- `Intent`
- `Plan`
- `Result`

This layer should stay simple.
Humans should not need to manage internal execution primitives directly.

### Control Layer

This is the organizational control model:

- `Context`
- `Resolution`
- `Team`
- `Authority`

This layer determines project context, execution shape, ownership, approvals, and policy scope.

### System Layer

This is the operating model implemented by Kyberion:

- `Execution`
- `Evidence`
- `Memory`

This layer handles task sessions, missions, artifacts, deliveries, audit traces, distillation, and reuse.

## 4. Loop Stages

### 4.1 Intent

What the organization wants to achieve.

Examples:

- `Build a banking app`
- `Create a test plan`
- `Prepare this month's operational report`

### 4.2 Context

The governing situation around the request:

- project
- tier
- service bindings
- constraints
- existing knowledge
- previously learned patterns

### 4.3 Resolution

The structured decision about the shape of work.

Typical outcomes:

- direct answer
- task session
- mission
- project bootstrap

### 4.4 Outcome Design

The explicit design of what success should return.

Examples:

- artifact
- report
- approval-ready plan
- service change
- delivery record

### 4.5 Runtime Design

This stage defines the light-weight execution primitives beneath the governed contract:

- owner model
- worker assignment policy
- coordination record (owner-to-worker handoff/review log)
- transient working memory

This is where Kyberion may borrow runtime mechanics from simpler multi-agent frameworks without giving up planning or governance authority.

### 4.6 Teaming

Who should handle the work:

- specialist
- specialist team
- external service
- human approver

### 4.7 Authority

What can proceed autonomously and what must be approved.

This stage binds:

- policy
- approvals
- role boundaries
- risk controls

Effective share grants are recalculated from active edges and current resource provenance. A downstream grant requires a reachable grantor with operate access. Parallel grant paths retain the strongest reachable role and the strictest audience floor, independent of record order.

Live share-link registrations copy the link's expiry from the graph and leave the active registry view at that boundary. The Concierge registry rechecks current provenance, tenant status and grant reachability on active reads. A persisted graph reloads changed, verified ledger state before serving share-link access, including revocations issued in another process. Explicit revocation evicts matching registrations and prevents re-registration. Legacy registrations without a recorded expiry require reconnection.

### 4.8 Execution

A WorkItem that declares an external effect target acquires effect ownership when claimed. Scheduling lease expiry does not settle that ownership. Conflicting work waits for the original attempt's completion evidence or its governed settlement.

The actual work:

- task sessions
- missions
- actuators
- external deliveries

### 4.9 Accounting

The traceable record of what happened:

- artifacts
- evidence
- audit trail
- ledger records
- delivery state

### 4.10 Learning

The promotion of completed work into reusable organizational memory:

- patterns
- SOPs
- templates
- hints

This is how Kyberion becomes more capable over time.

## 5. Why This Model Matters

This model generalizes organizational work without flattening all work into the same execution path.

The same loop can govern:

- company formation
- product development
- compliance work
- finance operations
- customer reporting
- service operations

What changes is not the loop itself, but:

- context
- outcome
- authority
- execution shape

## 6. Relationship to Enterprise Operating Kernel

`Organization Work Loop` is the parent conceptual model.

`Enterprise Operating Kernel` is the enterprise framing that operationalizes this model with:

- leadership intent and approval
- control plane responsibilities
- accountability
- corporate memory

In short:

- `Organization Work Loop` explains the general organizational mechanism
- `Enterprise Operating Kernel` explains how Kyberion implements it at company scale

## 7. Design Test

A capability fits the work loop only if all of the following are true:

1. The desired outcome can be stated in human terms.
2. The system can resolve the correct work shape.
3. Authority and approvals can be enforced.
4. Evidence can be produced after execution.
5. Learning can feed back into future work.

If any of these fail, the capability is not yet part of the governed work loop.

## 8. Return paths and user interaction

- **Missing intent:** ask an outcome-changing question and keep work identity. An answer does not approve an unrelated effect.
- **Approval required:** use existing DecisionCard/approval-store; explain exact effect, evidence and silence semantics. Park that effect and continue independent authorized work.
- **Approved:** re-read current scope, policy and bound content, use an existing apply claim/receipt where supported, and verify the effect. Approval alone does not prove a continuation exists or ran.
- **Rejected, expired or revoked:** do not execute, reopen on every tick, or reinterpret silence. Changed requests are new revisions with applicable checks.
- **Unknown outcome:** reconcile the original attempt before retrying. Process death or lease expiry does not prove no effect occurred.
- **Verification failure:** classify evidence and repair only within authority and retry budget. Permission/authentication/governance failures are not repair mandates.
- **Correction:** link feedback to delivered work and scope, revise the result, and capture a separate candidate if useful. Capture is not approval/publication.
- **Next work:** retrieve a stable eligible snapshot, record the applied lesson and measure the outcome. Storage or promotion is not proof of use or improvement.

The user sees request → necessary clarification/decision → understandable progress → verified result → correction if needed, without repeating the request across internal handoffs.

## 9. Implementation boundaries and acceptance evidence

The loop is a design obligation, not a claim that all surfaces are wired end to end.
At the 2026-10-20 governed-continuation integration:

| Boundary             | Existing mechanism and limit                                                                                                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope                | scope-context, entity-scope and typed WorkItems exist. Metadata is not authority; adapters must preserve runtime isolation.                                                                                      |
| Human intervention   | Explicit human-directed preparation binds the original WorkItem to a planned mission and shared alignment review. The watchdog resumes only its exact fresh approval claim; autonomous shadow remains unchanged. |
| Delegation           | Preflight/task contracts bound eligible workers. Organization-only surface A2A is not supported merely by attaching metadata when the receiver requires mission-bound security scope.                            |
| Judgment integration | Canonical sensitive failures must not enter autonomous repair; declared verdict schemas and meaningful predicates must be enforced before routing.                                                               |
| Feedback             | Canonical memory scope and correlation exist. Legacy unscoped records remain legacy, never silently adopted into a tenant.                                                                                       |
| Promotion            | Authenticated review publishes confidential tenant, organization or project SOPs at exact scoped paths. Unsupported owner/audience/mission/task restrictions remain review-only, never broadened.                |
| Learning evidence    | Canonical publication receipts bind both artifact hashes; delivered snapshots bind exact bytes to work. Delivery, cited use and verified outcome are separate evidence, not proof of measured improvement.       |

The acceptance suite must cover continuity across clarification, delegation, approval hold/resume, verified delivery, scoped feedback, review/promotion and next-work use. Each work item traverses only the applicable stages; simple work does not acquire unnecessary questions or approval gates. Cover duplicate inputs, denial/expiry, changed approved content, unknown outcomes and cross-scope contamination. Mocked tests, recorded closure and builds are separate evidence classes from authenticated live business execution.

### 9.1 Scoped SOP review in the existing surfaces

Chronos Knowledge is the preparation and publication surface: select an exact candidate, save its curated title/summary/content/evidence, request human review, then explicitly publish the approved SOP. The request opens the existing shared Approvals view, including mission-less and terminal decisions. Concierge links the same candidate to Chronos rather than introducing another editor or approval store.

The canonical request freezes the reviewed payload and destination. Every queue writer and publication retry must preserve that binding; a changed proposal needs a new candidate. Candidate keys are selectors, not authority. Server-resolved tenant, organization and project visibility is applied before candidate or approval details, counts, decisions and passkey operations. Owner/audience and unsupported scope restrictions remain review-only. Scoped details are not broadcast through shared notifications or the legacy knowledge-preview route.

A lost response is an unknown result, not permission to resend. Refresh the exact candidate/review first. Publication reconciles canonical artifact hashes and approval consumption before marking the queue promoted; a retry after final queue persistence fails must retain identical artifact bytes and receipt. The publisher's existing scoped service authority may read only the fixed proof artifacts after binding and current-approver checks, never an arbitrary viewer-supplied path. A verified receipt makes the SOP eligible for existing same-scope retrieval; it does not grant execution authority or relax the autonomous shadow mandate.

### 9.2 Outcome, Artifact, Evidence, Delivery and Result

**Outcome is what we intend to achieve. Artifact is what we produce. Evidence supports what
we claim. Delivery records where it was sent. Result tells the user what is known and what
remains.** These are responsibilities in the existing work loop, not five new stores or a
second completion state machine.

| Concept  | Question                                                             | Existing owner                                                                       |
| -------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Outcome  | What result and success criteria did we agree on?                    | `task/outcome-contract.ts` `OutcomeContract`                                         |
| Artifact | What output is referenced, of which kind?                            | `workforce/artifact-record.ts` `ArtifactRecord` and scoped artifact storage          |
| Evidence | What supports this criterion or claim, and who reported/verified it? | `TaskResultBlock.acceptance_evidence`, mission evidence and existing review receipts |
| Delivery | Which destination reports pending, delivered or failed?              | `ArtifactRecord.delivered_to` and Surface Outbox receipts                            |
| Result   | What can we tell the user, including gaps and next needs?            | `task/outcome-result.ts` `projectOutcomeResult`                                      |

An Artifact is an output; Evidence is the role a record plays in supporting a claim. The
same screenshot can be an Artifact and Evidence. Approval and review receipts retain their
existing owners. An Outcome catalog entry is a reusable output pattern, not proof that its
success conditions have been met. A Delivery Pack groups outputs, not delivery receipts.

Example: for a weekly report, the Outcome is "totals match the source and sources are
cited". The DOCX is the Artifact. A comparison log and review receipt support the criteria.
The report can already be sent while its review is outstanding, or be reviewed before it
is sent. Result must expose these states separately.

#### Implemented contract and integration

`projectOutcomeResult` is a pure, versioned projection. It consumes an existing OutcomeContract,
and is exported through the existing `@agent/core` API. Its remaining inputs are
an optional validated TaskResultBlock, output references and already scope-authorized
ArtifactRecords. It performs no lookup, grants no access and creates no Result ledger.
Callers remain responsible for authorization, scope and current-record selection.

- References do not assert file existence, revision identity or byte verification.
- Criterion evidence matches the trimmed criterion exactly. A pass without nonblank evidence remains
  `unassessed`; some supported criteria are `partial`. An explicit failed report is retained even
  with blank evidence and wins over a duplicate
  pass. All passed reports yield `reported_passed`, even when the requested method is
  `review_gate`. `verification_done` stays a separate list of reported checks.
- This projection reports worker evidence; it does not authenticate or accept independent
  verification. Existing mission review, artifact-quality and human-acceptance gates keep
  their authority. A verification receipt is not inferred from prose or an output path.
- Delivery is `unknown` without a recorded binding; otherwise current binding states are
  retained. Output references without a corresponding receipt remain in `untracked_artifact_refs`;
  a mixture of delivered and untracked outputs is `partial`. Any failure yields `failed`,
  mixed delivered/pending is `partial`. A send receipt
  does not assert human readership or acceptance and never changes verification state.
- Task Session completion saves a regenerable `completion_summary.outcome_result`, built
  from that session's output references. It does not load another artifact by ID or invent
  delivery/verification evidence. Re-saving rebuilds it; reopening removes it.

#### Compatibility and remaining migration

Existing mission and Task Session completion gates remain unchanged. In particular,
`validateOutcomeContractAtCompletion` still checks legacy reference presence when evidence is
required; it does not verify a criterion. Legacy `CompletionReconciliation.delivered` and
`completion_summary.delivered` describe matched goal/evidence items, not transport delivery.
New consumers use the explicitly named `verification` and `delivery` axes. Older saved sessions
may lack `outcome_result`; absence must not be displayed as verified or delivered.

The generic projection and Task Session snapshot are implemented here. Mission summaries,
provider replies and individual surfaces still use their existing formats; migration should
adapt their authorized records into this same projection rather than create a competing Result.
Binding verification to immutable artifact versions remains the responsibility of existing
review receipts; this projection alone does not establish that binding.

### 9.3 Unattended execution under standing authority

An unattended run can delegate, verify and reach a terminal result under existing
authority without requesting a human decision during that run. Record terminal
state, outcome verification and the number of human decisions independently.
An unmet criterion remains visible even if the run terminates on schedule.

| Boundary                  | Evidence required for an unattended run                                                                                                                                                                                     |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admission and action      | Bind the applicable Charter and Grant to the mission. Check scope, destination, budget, expiry and revocation at each governed action. Each child receives a subset of that authority.                                      |
| Outcome and delegation    | Persist the outcome criteria and fallback policy. Link each WorkItem claim, result and accepted artifact to the same mission and contract revision.                                                                         |
| Verification and recovery | Bind verifier identity and evidence to the exact artifact revision. Reconcile a lost response before retrying an effect. Continue unrelated WorkItems if one becomes ineligible, and report unmet criteria at the deadline. |
| Model data use            | Carry the chosen restriction to each reasoning boundary, including fallback, review, compaction and distillation. A worker that cannot prove the restriction must refuse the affected send.                                 |
| Feedback                  | Retain operational evidence under its existing scope. Track improvements by delivery, reported use and measured outcome. A knowledge record does not carry execution authority.                                             |

The first onboarding rehearsal uses public synthetic inputs, a report worker and a
separate verifier. Functional acceptance requires receipts from both under a
single mission ID and zero human approval requests during the run. Reliability
acceptance requires recovery after worker interruption and no duplicate effect
after replay. The onboarding result shows the actual model, verification status,
and the next check for any blocked step.

The machine-gate preview assesses declared gate checks. The runtime readiness
diagnostic reports operating and learning signals. The process-local reasoning
restriction applies through endpoint-gated backends. A complete rehearsal also
needs persisted model posture across worker boundaries and proof of terminal
completion. The current shadow mandate supplies planning evidence only.

## 10. Companion Documents

- `knowledge/product/architecture/enterprise-operating-kernel.md`
- `knowledge/product/architecture/project-mission-artifact-service-model.md`
- `knowledge/product/architecture/management-control-plane.md`
- `knowledge/product/architecture/corporate-memory-loop.md`
- `knowledge/product/architecture/surface-responsibility-model.md`
