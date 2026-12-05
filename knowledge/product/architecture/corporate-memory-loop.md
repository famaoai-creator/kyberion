---
title: Corporate Memory Loop
category: Architecture
tags: [architecture, memory, distillation, sop, patterns, learning]
importance: 9
author: Ecosystem Architect
last_updated: 2026-12-05
kind: evergreen
---

# Corporate Memory Loop

## 1. Purpose

An enterprise operating kernel must do more than execute work.
It must improve the organization's memory over time.

The corporate memory loop defines how completed work becomes reusable organizational capability.

## 2. Core Loop

```text
Execute
-> Capture
-> Assess
-> Distill
-> Promote
-> Reuse
```

This is the Accounting/Learning return path of the [Organization Work Loop](organization-work-loop.md), not an independent execution or approval system. Reuse returns to the next work item's Context and Resolution.

## 3. Stages

### 3.1 Execute

Work is performed through:

- task sessions
- missions
- controlled service interactions
- governed artifact production

### 3.2 Capture

The system should retain:

- produced artifacts
- evidence
- traceability references
- approvals
- source context
- execution summaries

This stage is about preserving enough material for later explanation and improvement.

### 3.3 Assess

Not every completed execution should become a candidate.

Before distillation, Kyberion should run a deterministic assessment that checks whether the output is actually reusable.

Examples:

- browser workflows need a trace, an interactive apply step, and a concrete target
- task sessions need a governed artifact and a reusable structure
- generic completions should remain as execution records only

Assessment is a gate, not a memory object.

### 3.4 Distill

The system should extract reusable understanding such as:

- what pattern worked
- what failed
- what caused delay
- what template should be reused
- what guardrail should be strengthened

Distillation should prefer structured records over raw log accumulation.

### 3.5 Promote

Useful learning should be promoted into governed memory forms such as:

- SOP entries
- role guides
- project patterns
- reusable plan templates
- standard intents
- evidence-backed operational hints

High-impact changes may require explicit human ratification.

### 3.6 Reuse

Future resolution and planning should draw on:

- proven patterns
- prior project outcomes
- specialist performance history
- learned clarification prompts
- known risk and approval boundaries

This is how Kyberion becomes more capable as an organization works through it.

## 4. Memory Objects

The corporate memory loop should operate over:

- `Artifacts`
- `Evidence`
- `Pattern records`
- `Knowledge cards`
- `Role guidance`
- `SOP candidates`
- `Approval precedents`

Not every completed task should become a permanent rule.
Promotion should remain selective and governed.

## 5. Relationship to Vault and Knowledge

The memory loop spans both general knowledge and governed sensitive memory.

### Public or general reusable memory

Suitable for:

- generic patterns
- operational templates
- non-sensitive reusable procedures

### Vault-backed or sensitive memory

Suitable for:

- approval evidence
- sensitive business precedent
- privileged service details
- high-trust organizational memory

Vault remains the trust boundary for sensitive learning.

## 6. Snapshot vs Durable Store

Kyberion also distinguishes between:

- the **current memory snapshot** used by a running session
- the **durable memory store** that receives updates for later reuse

Snapshot reads should remain stable during a run. Durable writes should be preserved immediately, but they should not force the current session to re-interpret itself mid-turn.

This separation is documented in [`memory-snapshot-protocol.md`](../orchestration/memory-snapshot-protocol.md) and is used by memory-backed resolution flows such as intent-contract learning.

## 7. Design Rules

### 7.1 Logs are not memory

Raw logs alone do not produce organizational learning.
They must be distilled into reusable forms.

### 7.2 Evidence before promotion

Reusable knowledge should be linked back to evidence.
Memory without accountability becomes folklore.

### 7.3 Candidate before promotion

The system should distinguish:

- execution record
- distill candidate
- promoted memory

Those are separate stages.
Promotion should not happen directly from a raw completion unless the governing policy explicitly allows it.

### 7.4 Reuse should improve resolution

The main value of memory is not archival.
It is better future work:

- faster resolution
- better plans
- better approvals
- fewer repeated mistakes

### 7.5 Human ratification for structural change

Changes to high-impact procedures or organizational rules should be reviewable and, where appropriate, approved before promotion.

### 7.6 Preserve scope, provenance and authority

Feedback binds to trusted work context, not scope claimed by a model or correction payload. Preserve tier, tenant, organization, project, mission/task and owner/audience restrictions where applicable, together with source feedback/correlation and evidence. An aggregated candidate may link several work items; it must not pretend they were one execution or combine different scopes.

Tenant-scoped mission candidates capture the project ID from the persisted mission's project relationship when the mission names an organization. Promotion and retrieval receive that captured project scope.

Review rejection hints share the tenant's existing hint partition. Their reusable guidance comes from the rejection category. The worker brief prioritizes concrete examples from its own mission, then its own organization and project. Hints from other projects and legacy hints with a recognized category contribute only the category guidance. Project and mission IDs record the origin and guide selection within the authorized partition.

Scope is captured, not inferred (D8). Every learning is one `MemoryCandidate` with a `kind` (lesson, heuristic, process_improvement, hint, execution_feedback, organization_learning, advisory, asset_promotion) and a `lane`, both written at capture. Registration rejects a confidential or personal candidate that has no scope envelope (`MEMORY_SCOPE_REQUIRED`), so a producer passes the tenant (or the personal owner) it ran in; a producer that has none skips the capture and says so. Rows written before `kind`/`lane` existed gain them on load; their scope is never inferred.

One queue, one promotion path. Organization learning candidates (`pnpm organization learning`), process-improvement proposals (`pnpm mission improvements`), background-review patch proposals (`pnpm background-review`), execution-feedback proposals (`pnpm kyberion improvements`), learning-intake reuse plans (`pnpm kyberion learning prepare`), service procedure candidates and mission-seed reuse proposals (both decided on the Concierge reuse-proposal panel, `decided_via: concierge`) are queue rows too. A completed browser-extension run is a plain personal learning of the local owner (not captured without one). Their facade decides them (the row's `origin` names it, and `origin.decided_via` names the command), and the generic promotion workflow refuses them (`MEMORY_PROMOTION_OWNED`). A session background-review proposal lives in its owner's personal partition and is addressed with its exact scope. A `DistillCandidateRecord` is written only as the receipt of a promotion (`tests/distill-candidate-receipt-boundary.test.ts`; no producer writes a proposed one any more). Their old stores are read-only, with a one-release `migrate` (`pnpm kyberion learning prepare --migrate` for the reuse proposals) that imports pending items with their real scope and reports the ones it cannot scope. Concierge and Presence Studio list the queue-row proposals for the viewer resolved server-side, each with how it is decided, and the old records after them as history. Runtime hints live in one hint store partitioned by scope (`active/shared/runtime/hints/<tier>/<tenant|shared>/`); every `HINTS.md` is a view generated from it — the product view from public hints only, a tenant view from that tenant's hints only.

A legacy unscoped candidate is not silently adopted into the current organization. If the publisher cannot preserve a narrower scope, keep the proposal review-only; never drop fields to make promotion succeed. The scoped SOP handoff preserves confidential tenant, organization and project scope through authenticated review, exact publication and scoped retrieval. Owner/audience/mission/task restrictions and other unsupported scope fields remain review-only. A success does not grant execution authority.

Approval precedents explain past decisions. They do not renew consent, grant permissions, change security policy or authorize new external effects. Delegation and repair retain the current authority floor after learning.

### 7.7 Prove consumption, not just storage

Distinguish candidate capture, assessment, review, promotion, exact publication verification, retrieval into a stable snapshot, application to a work item, and measured outcome. A queue state or promoted reference proves only that recorded stage. Aggregate usage cannot establish which scoped lesson improved which result.

Reuse the existing memory-promotion queue and snapshot protocol. Do not add a second inbox to hide unsupported transitions. Corrections that invalidate a lesson are new reviewable evidence; running sessions do not silently replace their pinned snapshot. Same-scope subsequent work retrieves an independently verified publication without repeating its completed review. Approval revocation and current reviewer authority remain checked; completed publication proof, not a status label, permits ordinary reuse after the original review window expires. Completion attribution uses the delivered immutable bytes even when the source file has since changed.

### 7.8 Supported review-to-use operator sequence

For a uniquely identified confidential scoped SOP candidate, use the existing
mission controller and keep the identical curation throughout:

1. Inspect with `memory-review <ID> --tenant-slug <TENANT>`.
2. Open the exact human card with `memory-approve <ID> --tenant-slug <TENANT> --curation-json <JSON> --request-approval`.
3. Decide in the authenticated shared approval surface. A typed human label is not proof.
4. Apply that review with the same curation and `--approval-ref terminal:<REQUEST_ID>` instead of `--request-approval`.
5. Publish with `memory-promote <ID> --tenant-slug <TENANT>`; preserve its exact organization/project scope from the candidate. Unsupported restrictions or ambiguous IDs stay held.
6. Later same-scope work retrieves the verified snapshot through normal task provisioning. It does not repeat completed review or acquire any new execution authority.

The curation/request/apply/publish steps are currently CLI-mediated; the shared UI
approves the presented content. This is not a new graphical editorial workflow.
The real-store acceptance test is `knowledge-learning-delivery.e2e.test.ts`;
its worker transport is mocked, so passing it is not live business execution.

### 7.9 Measure reach, not just storage

A promoted record helps only if retrieval can find it. Memory-loop health (`libs/core/knowledge/memory-loop-health.ts`) reports one line, counts only, safe for public surfaces:

`memory_loop: promoted N → reachable N → retrieved N → opened N → used N (last 28 days)`

- **promoted** — promoted record files on disk (product/public lanes plus each registered tenant's evolution lane).
- **reachable** (title-cue reachability) — live product/public promoted records that a probe built from their own title cue (the first three query words of the indexed title) delivers: the record ranks within the largest context-pack budget (5) at or above the delivery min score (`PROMOTED_KNOWLEDGE_MIN_SCORE`, 0.08), through the same index, ranking, scope admission and retired-record filter as delivery (`measurePromotedKnowledgeReach`). It is a floor, not findability: the probe reuses words from the record's own title, so it cannot measure the effect of tags or how task-shaped queries (mission topics) rank a record. A record that fails it is hidden even from its own words. Only the weekly curation pipeline measures it (`options.measure_memory_reach`); other callers print `reachable n/a`. A second line reports `tagged` and `titled` coverage (records whose frontmatter has at least one tag / a `title`).
- **retrieved** — distinct promoted records delivered into a context pack in the window (usage aggregate `last_delivered_at`).
- **opened** — distinct promoted records a worker opened in the window (usage aggregate `opened_count` / `last_opened_at`). The slot exists, but nothing records it yet; it stays 0 until a later change adds the producer.
- **used** — distinct promoted records a worker reported as used (`last_used_at`).

New records carry retrieval frontmatter. `buildPromotedMemoryRecord` stores `retrieval_metadata` on the record and the Markdown renders it as frontmatter: `title` (the lesson heading; a mission-id-shaped heading falls back to the summary's first sentence), `tags` (kind, tier, domain, then capped content tags: declared tags, matched concept-registry ids, stable tokens for module/file paths named in the text, salient terms; a public record tags only paths under `knowledge/public/`, `knowledge/product/` or product-source roots, and other tiers drop references into a higher tier), `last_updated` (promotion date), and `role_affinity` / `runtime_stages` only when the candidate declares them. Long trigger phrases become short cues; their full text is kept in `## Content` (appended after curated content). Promotion refuses a candidate from which no content tag (declared, path or salient term) can be derived. Records written before this change render byte-identically. Scoped publication verification recomputes the frontmatter from the approved record and rejects any difference; only concept-registry tags may follow registry changes.

Freshness scanning covers `knowledge/product/evolution/` through the taxonomy prefix marked `curation_findings: advisory`: the curation report counts its findings in a separate section and never lists them as breaches or archive advisories.

Next: existing records gain frontmatter only through an approval-gated backfill that applies `proposePromotedMemoryFrontmatter` (the builder's derivation, from the stored record fields only); this change does not rewrite them. Direct CLI sessions do not build context packs, so they do not retrieve promoted records (`retrieved` stays 0). Recall for those sessions is the next step.

## 8. Success Criteria

The corporate memory loop succeeds when:

- completed work improves future work
- recurring requests become easier to resolve
- repeated failures produce explicit guardrails
- successful patterns become reusable templates
- organizational knowledge outlives any single session or operator
