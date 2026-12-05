---
title: Corporate Memory Loop
category: Architecture
tags: [architecture, memory, distillation, sop, patterns, learning]
importance: 9
author: Ecosystem Architect
last_updated: 2026-12-06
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
- **opened** — distinct promoted records their recipient opened (read) in the window (usage aggregate `opened_count` / `last_opened_at`, written by `recordKnowledgeOpened`; today the direct-session producers below). Opening is never using.
- **used** — distinct promoted records reported or confirmed as used in the window (`last_used_at`), over every channel. The channel line below splits it.

New records carry retrieval frontmatter. `buildPromotedMemoryRecord` stores `retrieval_metadata` on the record and the Markdown renders it as frontmatter: `title` (the lesson heading; a mission-id-shaped heading falls back to the summary's first sentence), `tags` (kind, tier, domain, then capped content tags: declared tags, matched concept-registry ids, stable tokens for module/file paths named in the text, salient terms; a public record tags only paths under `knowledge/public/`, `knowledge/product/` or product-source roots, and other tiers drop references into a higher tier), `last_updated` (promotion date), and `role_affinity` / `runtime_stages` only when the candidate declares them. Long trigger phrases become short cues; their full text is kept in `## Content` (appended after curated content). Promotion refuses a candidate from which no content tag (declared, path or salient term) can be derived. Records written before this change render byte-identically. Scoped publication verification recomputes the frontmatter from the approved record and rejects any difference; only concept-registry tags may follow registry changes.

Freshness scanning covers `knowledge/product/evolution/` through the taxonomy prefix marked `curation_findings: advisory`: the curation report counts its findings in a separate section and never lists them as breaches or archive advisories.

Next: existing records gain frontmatter only through an approval-gated backfill that applies `proposePromotedMemoryFrontmatter` (the builder's derivation, from the stored record fields only); this change does not rewrite them.

**Prompt-time recall into direct sessions.** Direct host sessions (Claude Code, Devin, Codex) build no context pack, so they receive promoted records through their UserPromptSubmit hook instead (`libs/core/knowledge/host-session-recall.ts`, `recallForHostPrompt`). The hook adapters only translate host input; the shared builder owns the policy:

- **Skip without a query** — slash and `!` commands, acknowledgements and verdicts (the acceptance-candidate policy plus a short en/ja acknowledgement list), echoes of `kyberion` / `approvals` commands, prompts under 3 content words once code blocks and URLs are removed, and (for scripts written with spaces) under 20 characters. Japanese and Chinese prompts are judged by content words alone. A command echo is a runner prefix (`pnpm`, `npx`, `$`) before `kyberion` / `approvals`, or the lowercase command word followed by a subcommand and either a flag or at most three arguments; prose that mentions Kyberion is not one. Content words come from the index query split minus the existing stopword lists, at most 16.
- **Rank, then gate** — `findRelevantPromotedKnowledge` (8 candidates, `PROMOTED_KNOWLEDGE_MIN_SCORE`, retired records dropped), then an absolute-match gate: at least two distinct query terms match at word boundaries (title, tags, excerpt; CJK by segment) and at least one of them is in the title or tags. Lexical score alone cannot tell "ok thanks" from a task prompt on the real corpus. One matched term must also be rare: it appears in at most `rare_term_max_df_ratio` (default 3%) of the reader-visible promoted records (title, tags and excerpt, counted in the same index pass and cached per process), and it is in the record's title, tags or gist sentence. Common words such as "test" or "boundary" never carry a record on their own. Two-letter technical terms (`gh`, `pr`, `ci`, `ui`, `db`, `id`) count as query words for the gate only and are kept out of the ranking topic, where they would match inside other words.
- **Caps** — 3 records per prompt, 12 per session (`session_cap`), never the same record twice in a session. The caps cover both lanes together.
- **Disclosure: the public lane** — product/public promoted records, read as the public scope (`HOST_SESSION_RECALL_SCOPE`), are eligible in every session. Personal memory is never recalled.
- **Disclosure: the tenant lane** — a session bound to a tenant also receives that tenant's own promoted records. Tenant material then lands in a third-party provider transcript, so every uncertain fact fails closed to the public lane or to no recall:
  - _Binding, server-side only_ (`resolveHostSessionRecallBinding`): `resolveIdentityContext().tenantSlug` — the tenant-bound execution scope, else `KYBERION_TENANT`, else the operator's scope.env (`pnpm scope use`), else mission state. Never `currentScope()`, which infers a tenant from cwd or git, and nothing typed: no flag, no prompt text. A malformed bound slug, an execution scope and env that name different tenants, or an identity that cannot be resolved recall nothing (`skipped: scope_invalid`).
  - _Frozen per session_ — the first non-trivial prompt pins the session's lane in the public ledger partition (`lane`, no tenant name) as soon as its binding is resolved — before any ranking and before any budget or session-cap check can return — and, for a bound session, opens the tenant ledger in that tenant's partition. A later prompt keeps the tenant lane only while its binding names the tenant whose partition holds the session ledger; otherwise the session drops to the public lane for the rest of its life (the pin keeps the item count and last ordinal, so the cap and the ordinals continue, and is refreshed on the session-cap and pre-ranking deadline paths too). An unbound session never widens to a tenant later; a first prompt with an invalid binding pins the session to the public lane for good (fixing the scope mid-session does not reopen it — start a new session); trivial prompts (skipped before the binding check) never pin, so the first non-trivial prompt decides; and an unreadable pin is set aside and replaced by a saved public pin at once, so no later prompt — whatever its budget — can open the tenant lane from it.
  - _Known host, known endpoint_ — the provider is decided from the host, so the host must be positively identified by the environment it exports to its hook processes (`hostSessionRecallHostIdentified`): Claude Code by `CLAUDECODE=1`, `CLAUDE_CODE_ENTRYPOINT` or an `AI_AGENT` of `claude-code…`; Devin by its markers (`DEVIN_PROJECT_DIR`, `CHISEL_SESSION_DB`, `AI_AGENT=devin…`; `isDevinHostEnv`); Codex by its own hook adapter, which only Codex's hook configuration runs. Otherwise the lane closes as `host_unidentified` — the hook's fallback to `claude` for an unknown host never opens it. The markers are inherited environment, so a host CLI started from inside another host's shell carries the outer host's markers too: when Claude Code's and Devin's markers are both present, neither host is assumed and the lane closes as `host_ambiguous` for a session named `claude` or `devin` (no marker wins; `hostSessionRecallHostClosure`). A Codex session is named by its own hook and is unaffected. Residual risk: a nested CLI whose outer host exports no marker (or whose markers were cleared) is identified by its own markers alone. The payload's `transcript_path` was considered as a second signal and not adopted: no host documents it as an identity claim, so it would not be deterministic. The host's model endpoint must be verifiable (`HOST_ENDPOINT_VERIFICATION`). Codex is not: it selects its provider with `model_provider` in `~/.codex/config.toml`, a profile or `-c`, none of which reaches the hook environment, so its tenant lane stays closed as `endpoint_unverifiable` (public recall continues). Opening it needs a verified endpoint source — a governed reader of the Codex configuration or an approval-bound endpoint declaration — which this table is the seam for. For Claude Code and Devin the endpoint must not be redirected (`hostSessionRecallEndpointOverridden`), judged on the hook environment and, for Claude Code, also on the `env` block of this checkout's project settings (`.claude/settings.json`, `.claude/settings.local.json`, found the way external-hook discovery finds them: regular files below the root, no symlinks); a settings file that cannot be read as an object of scalar values closes the lane as `endpoint_unverifiable`: a base URL (`ANTHROPIC_BASE_URL`; Codex `OPENAI_BASE_URL`) is bound only when it is `https` on one of the provider's declared `endpoint_domains` in `provider-egress-policy.json` with no port or credentials, and a cloud-platform or local route (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, `ANTHROPIC_{BEDROCK,VERTEX,FOUNDRY}_BASE_URL`; Codex `CODEX_OSS_BASE_URL`, `CODEX_OSS_PORT`) is a different processor and is never bound; either closes the lane as `endpoint_override`. Residual gaps: the user-level `~/.claude/settings.json` (and managed policy settings) are not read, so an endpoint set only there and not exported to the hook is not detected; no Devin endpoint override is known.
  - _Egress before any confidential text_ — `evaluateProviderEgress({ provider, dataTier: 'confidential', tenant_slug })` with the host's provider id (Claude Code `claude`, Devin `devin`, Codex `codex`) must allow it on its own evidence: `training_use: none` declared or attested for the tenant, or local-only. An `approved_providers` exception is an operator exception, not evidence that the provider does not train, so it keeps the lane closed (`egress_exception`; the reasoning-send gate's rule). An unregistered or unreadable tenant, or a missing or invalid policy, denies (`egress_denied`). Every provider ships `training_use: unknown`, so the lane stays closed until an operator runs `pnpm onboarding llm attest --tenant <slug> --request-approval`.
  - _The tenant's charter_ — when an organization charter is in force for the tenant, two rules must both hold, or the lane closes as `charter_denied`: its `information_flow.processor_ids` (if declared) must admit the provider for purpose `memory:host-session-recall` with category `unknown` (`evaluateCharterProcessorScope`, the rule the reasoning-send gate uses; a hit stop tripwire also denies), and its `data_tier.read` must list `confidential:<tenant>` — a charter whose read envelope does not include the tenant's own confidential tier has not agreed that this material may be read on the operator's behalf, whatever its processor list says. Without a charter in force only the egress rule applies. Charter errors (two in force, an unreadable file) close the lane as `lane_error`.
  - _On a closed lane_ — the prompt receives the public lane only, the result and audit row say `lane: tenant_denied` with `tenant_closure` (`host_unidentified`, `host_ambiguous`, `endpoint_override`, `endpoint_unverifiable`, `egress_denied`, `egress_exception`, `charter_denied` or `lane_error`), and the agent's text says nothing about the tenant. An egress denial raises the gate's deduplicated ops alert once per session (`alertProviderEgressDenial`) with a slug-free log line, because the gate's own reason can name the tenant and the hook's stderr may reach the host transcript. When too little of the budget is left to scan the tenant lane, the prompt gets the public lane and the audit row says `lane: tenant_skipped`.
  - _Eligible records_ — retrieval goes through the tenant choke point, `queryTenantKnowledgeOutcome`, narrowed with `promotedOnly` to the tenant's own promoted lanes (`knowledge/confidential/<tenant>/evolution/`, never `confidential/common`), inside the tenant-bound `host_session_recall_reader` store grant. The grant reads only what this path reads — the tenant's profile, `knowledge/confidential/<tenant>/evolution/` (the promoted lanes, their record facts and the scoped publications of governed SOPs) and `knowledge/confidential/<tenant>/charters/` — never the rest of the tenant root (`connections/`, organization and project subtrees, ingested sources); it writes nothing and carries no base role, so its own rules are the whole of what it may do. It is an audited disclosure: opening it records one `store_grant.disclosure` audit entry. It opens at most once per prompt, only after every check that needs no tenant read (host, endpoint, egress) has passed, so the audit volume is at most one entry per non-trivial prompt of a bound, egress-admitted session and none for an unbound or denied session. A hit is kept only when it is a promoted record path under `knowledge/confidential/<tenant>/` (`^[A-Za-z0-9._/-]+\.md$` after the prefix, no `..`, no organization/project/mission/task/session subtree the session scope does not name), readable by `{tier: 'confidential', tenant_slug}`, eligible (memory provenance), verified when it is a scoped publication, and not retired. The two lanes merge by score (`mergeTenantKnowledgeHints`, the context pack's rule) under the same caps, gate and sanitizer; the rare-term rule counts the public and the tenant corpus together. A tenant line carries a third line: `confidential (<tenant>) — do not copy into public files, commits or PRs`.
  - _Partitioning_ — a bound session's receipts and session ledger are recorded under `{tier: 'confidential', tenant_slug}`, in the feedback-loop tenant partition (`active/shared/runtime/feedback-loop/tenants/<tenant>/`: `knowledge-delivery/`, `session-ledger/`, the usage aggregate) that audited tenant offboarding (`PHYSICAL_TENANT_LEARNING_ROOTS`) and the `feedback-loop/tenants` retention entry already cover; its public and tenant refs share that one scope. Nothing is cached. The public partition keeps only the slug-free pin.
- **Budget** — 800 ms counted from the hook's `main()` entry, after node start and the hook's static module load; the recall module is imported inside the UserPromptSubmit branch only, so its load counts against the budget and tool-use events never pay for it. The index build (one synchronous pass over the promoted corpus) cannot be interrupted, so it starts only while at least half the budget remains. The budget is checked again after ranking and before the receipt, and the usage-aggregate lock waits at most the remaining budget. Past it nothing is injected or recorded (the session's lane pin is written earlier, when the binding resolves); any error fails open. The governance context is built and written whatever recall does, because recall runs inside its own failure domain in each adapter. The UserPromptSubmit hook registration carries a 5 s host timeout as the outer bound. Measured on the live corpus (483 promoted records, 20 runs of the whole hook process): p95 655 ms with recall, 332 ms with it off.
- **What the agent sees** — a header saying the lines are reference only, may be outdated, and yield to the user's request and AGENTS.md, then one numbered line per record (`<title> (<YYYY-MM>) — <gist>` and its path), and a last line saying how a lesson counts as used: add `--lessons-used <n>` to `kyberion done`, the person confirms it, and reading a lesson is not using it. Codex has no permission dialog, so its last line names the command the person runs in their own terminal, `KYBERION_HOST_SESSION=codex:<id> pnpm kyberion done ok --decided-by user:<member-id> --lessons-used <n>`. The gist is the summary's first sentence, sanitized: NFKC-folded with Unicode format characters (zero-width, bidi) removed, then markup, code, whole tags, stray `<` / `>` and link targets removed, and sentences carrying a directive marker dropped (en: ignore, disregard, you must, you should, you are now, system:, system note, system prompt, assistant:, developer:, new instructions, override; ja: 無視, 指示に従, システム). The marker list is a heuristic, not a parser: an imperative lesson ("always rebase first") is legitimate content and is kept, and the header framing every line as reference is the primary defence. A record whose path is not plain product/public Markdown (`^knowledge/(product|public)/[A-Za-z0-9._/-]+\.md$`, no `..`) is skipped. Bodies are never injected.
- **Receipts** — each injection is a `recordKnowledgeDelivery` receipt with `recipient_kind: host_session`, mission id `session:<host>-<id>`, task id `<host>-<id>`, the public scope, and a `context_string` snapshot of the exact injected line. Its usage-aggregate update is one lock and one rewrite. The receipt row decides: no row, nothing is injected; once the row exists the records are injected and ledgered even if the derived usage counters fail (`derivedUpdated: false`, logged), so a receipt is never an orphan that lets a later prompt deliver the same record again. The per-session ledger (`active/shared/runtime/feedback-loop/session-ledger/<host>-<id>.json`, or the tenant partition's `session-ledger/` for a bound session; pruned after 14 days; a file that is not a readable ledger for its scope is set aside as `<host>-<id>.corrupt-<ms>.json` and the session starts a new one) keeps the append-only ordinal, path, title, delivery id, snapshot hash and the frozen scope key; the ordinal is the handle `kyberion done --lessons-used` cites. Every ledger writer — recall, _opened_ and the lessons resolution — re-reads and saves the ledger under one `host-session-ledger:<file>` lock. Recall ranks without it, then, under it, merges its copy onto the stored ledger (stored items keep `opened_at` / `confirmed*`, items another prompt appended stay, `lessons_resolved_at` comes from the stored copy), assigns the next ordinals, records the delivery and saves; it waits no longer than the prompt's remaining budget, and a lock not had in time injects and records nothing. Neither the receipt, the ledger nor the audit row holds the prompt or the query; the UserPromptSubmit audit row carries only `memory_recall: {considered, injected, skipped, lane, tenant_injected, tenant_closure, elapsed_ms}` — lane class, closure reason and counts, never a tenant name, title or path.
- **Settings** — `host_session_recall` in `knowledge/product/governance/knowledge-feedback-policy.json` (`enabled`, `max_items`, `max_per_session`, `deadline_ms`, `rare_term_max_df_ratio`); `KYBERION_MEMORY_RECALL` set to `off`, `0`, `false` or `no` disables it for the hook process.

**Opened and confirmed used in direct sessions** (`libs/core/knowledge/host-session-lessons.ts`):

- **Opened** — the session read a record recall delivered to it. Claude Code: a `PostToolUse` hook on the Read tool (`matcher ^(Read)$`, event argument `PostToolUseRead`). Devin loads the same settings, but its tools are named in lower case (`write`, `edit`, `exec`, so its read tool is presumably `read`), which this matcher does not match: Devin's opened is not captured yet. The hook runs on every Read, so the stable bootstrap (`scripts/provider_hook_entry.mjs`) returns before importing `dist/` unless `tool_input.file_path` is a `.md` file whose path contains `knowledge/` — read from the payload text without parsing it when `tool_input` comes first, as Claude Code sends it, so the file's content never keeps a read — and a non-knowledge Read costs node start-up only. Codex: its existing `PostToolUse` handler treats `cat`, `sed`, `head`, `tail`, `less`, `nl` and `kyberion read` as reads, parsing the command with the shell normalizer (`scannableUnits` / `simpleCommands`: wrappers, pipelines and `sh -c` payloads included), never a regex over the raw command; every other command is ignored. The path is resolved against the hook's `cwd`, realpath'd, and only the realpath is cut at a `knowledge/` segment (the unresolved path only when realpath fails, so another worktree of the repository still matches; a link named `knowledge/…` that points elsewhere never does), and compared case-folded per `platform-facts` with the session ledger, under the scope the ledger was frozen with (a tenant session's ledger only while the server-side binding still names that tenant). A match writes, under the usage-aggregate lock, `opened_count` / `last_opened_at` and then one scoped `knowledge-opened.jsonl` row (session, path, snapshot hash, delivery id, `recipient_kind: host_session`), and marks the ledger item's `opened_at`: at most once per session and record. A retry is keyed on the row: an existing row was counted, so a lost ledger mark is restored without counting again, and a counter that could not be saved leaves no row. A tenant session writes only to its own partition. Opened never moves a used counter. Every failure is debug-logged and swallowed; the hook never blocks a read.
- **Confirmed used** — a lesson counts as used only when a person confirms it, inside `kyberion done`: the agent proposes `pnpm kyberion done ok|tweak --decided-by user:<id> --lessons-used 1,3` (the session-local ordinals of the injected block) or `--lessons-used none`. Inside an agent session the statement goes through the host's own permission dialog (the acceptance ticket of `acceptance-host-prompt.ts`, whose digest covers the full argv, `--lessons-used` included); the card adds one line built from ledger titles only (no paths, no ids): "The agent reports these past lessons helped: …. Allow confirms this too." The card is built from the same plan the CLI checks, and the ticket stores the digest of that exact lesson set (session, used or none, each record's path and snapshot). When no set applies — no ledger, already resolved, an unknown ordinal, `redo` / `no`, or a host without recall — the card says "Past lessons cannot be confirmed here" and the ticket stores that none was shown. The CLI records lessons only when the ticket's digest equals its own plan's; otherwise it refuses the whole command before claiming the ticket, so neither the verdict nor the lessons are recorded on a card that showed something else. Allow confirms both the verdict and the lessons; Deny or no answer records nothing. The titles stay in the dialog's reason: the command comment, which the audit chain records with the command, never carries them. Before the ticket is spent the CLI checks every writer precondition: a Claude Code or Devin session, its frozen ledger, unresolved lessons, known and unrepeated ordinals, and a delivery receipt for each. It then records `recordExplicitKnowledgeUse` bound to the session's `host_session` deliveries with `confirmed_by: {member_id, method: host_permission_prompt | terminal}` (idempotent per scope, session, path and snapshot; also counted in `confirmed_used_count`), or, for `none`, `not_used_count` and then an `explicit_not_used` receipt for every lesson shown (a retry is keyed on the receipt), and marks the ledger `lessons_resolved_at`: lessons are resolved once per session, so a later `done` neither repeats the card line nor accepts `--lessons-used`. A lesson is marked confirmed (in the ledger, and in `confirmed_used_count`) only when its receipt carries `confirmed_by`: a use an agent reported earlier without a person stays unconfirmed and is reported as such, so the ledger channel and the aggregate agree. `--decided-by relayed` (or no `--decided-by`) with `--lessons-used` is refused: lessons need a person; so is `--lessons-used` with `redo` or `no`. In a person's own terminal (no agent detected) `--decided-by` holds without a ticket (method `terminal`) when stdin is a TTY; the session is found through `KYBERION_HOST_SESSION`, which there may also name it explicitly as `claude:<id>`, `codex:<id>` or `devin:<id>`. Codex has no permission dialog, so a Codex session's lessons are confirmed only that way; inside an agent session an explicit `codex:<id>` names nothing. `pnpm knowledge cite --used` is proposal-only for `host_session` deliveries: it records nothing for them and prints how to confirm via `done`; mission-lane cites are unchanged. `pnpm kyberion now` stays read-only and adds one hint whenever lessons were shown, none are resolved and a verdict is pending: "N past lessons were shown in this session. When you confirm the result you can also confirm which ones helped."
- **Channels** — the worker-report channel (`record-evidence --knowledge-used`, `dot_cite_knowledge_used`) stays as it was. Confirmed use (a person) and worker-reported use are reported apart.

Health adds an advisory channel line, counts only, from the session ledgers of the public partition and every tenant partition, summed without naming a tenant, and the usage aggregates: `memory_loop_channel: direct sessions: delivered N → opened O → confirmed used U (prompts considered C, injected I, p95 E ms); worker reports: used W`. `opened` and `confirmed used` count ledger items opened or confirmed in the window; `worker reports` counts distinct promoted records whose use was reported rather than confirmed by a person (`used_count` above `confirmed_used_count`). Its deliveries are already counted in `retrieved` (same usage aggregate); prompts skipped before ranking appear only in the audit summary.

## 8. Success Criteria

The corporate memory loop succeeds when:

- completed work improves future work
- recurring requests become easier to resolve
- repeated failures produce explicit guardrails
- successful patterns become reusable templates
- organizational knowledge outlives any single session or operator
