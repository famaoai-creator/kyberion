---
title: 'Phase Protocol: Review & Distillation'
tags: [governance, lifecycle, review]
last_updated: 2026-12-04
runtime_stages: [verification, delivery, retrospective]
---

# Phase Protocol: ⑤ Review & Distillation

## Goal

Capitalize on experience and perform environmental cleansing.

## Directives

1. **Victory Condition Check**: Verify that all mission goals have been met with objective evidence.
2. **Evidence first, promotion second**: preserve raw distillation under the mission's `evidence/distillation.md`. Queueing is not approval or publication. A steward classifies its knowledge domain, selects and shapes durable lessons from the evidence set, then approves and promotes only the curated candidate.
3. **Task Closure**: Complete the final report and move the mission folder to the archive. The retrospective task's deliverable `evidence/retrospective.md` is written by the team and recorded with `record-evidence` before `finish`. `finish` runs the retrospective generator, which writes the deterministic stats and improvement proposals to `evidence/retrospective-stats.md` and `evidence/retrospective.json`; it never creates or overwrites `evidence/retrospective.md`.
4. **Audit Reporting**: Include results from security scanners, test runners, and performance metrics in the final summary.
   Inspect the model evidence with `pnpm kyberion reasoning stats --mission-id <id> --json`. Cite the number of measured attempts when reporting averages or model quality. Only provider-reported identities can tie an outcome to a model.
5. **Unhandled Intent Reconcile**: Run `pnpm pipeline --input pipelines/reconcile-unhandled-intents.json` during review so newly surfaced unhandled intents are written to proposals and summarized before closure.

## Distillation and promotion flow

The mission's raw distillation remains at active/missions/<TIER>/<MISSION_ID>/evidence/distillation.md. The mission controller may enqueue an unclassified candidate referencing that evidence; queueing is not approval or publication. Review the mission's full evidence set, select reusable lessons, remove mission-specific details, and write a shaped candidate with applicability, steps, triggers, or outcome and evidence references.

A steward must explicitly classify the durable knowledge domain before approval:

- product: Kyberion product behavior, architecture, or governance. Must be public and unscoped, and cite evidence paths under knowledge/public/ or active/missions/public/ (not opaque logical references); never broaden tenant-confidential evidence. A sanitized public candidate is separate work.
- organization: organizational operating knowledge, routed to tenant scope or an explicitly shared common area.
- personal: private individual knowledge, kept in the personal tier under an explicit owner_nhi namespace.
- unclassified: not publishable.

Use memory-review, then approve with memory-approve --knowledge-domain product|organization|personal. Mission candidates also require --curation-json with title, summary, content, and evidence_refs selected from the original candidate evidence. This is the steward's explicit extraction step: do not copy distillation.md wholesale. Then run memory-promote after evidence and provenance checks. Separation of duties: a candidate records every agent principal of the process that proposed it (`proposed_by`), and approval by a process carrying any of them, or naming one in `--decided-by`, is refused with `[LEARNING_SELF_APPROVAL]`. To approve such a candidate, ask a different agent, or take the authenticated human path: `memory-approve <ID> --request-approval` (same curation), a human decides with `pnpm kyberion approvals --approve <request-id>` on an authenticated surface (not from an agent session), then `memory-approve <ID> --approval-ref terminal:<request-id>`; `--decided-by` is a label and never bypasses the check. Agent identity comes from environment markers, so it is a hint, not authentication: a process that clears every marker is not recognised as the proposer — only the `--approval-ref` path is authenticated. Promotion-lane self-ratification and the `pr_review` channel, whose reviewer ratifies at merge, are not actor approvals. The archived distillation.md remains immutable mission evidence; the promoted record is the discoverable durable knowledge, linked by source/evidence refs and candidate promoted_ref. A candidate remains visibly queued until curated/classified/approved/promoted or rejected; do not treat mission finish as promotion. Tier answers who may see the knowledge; domain answers whose durable knowledge it is. Never downgrade sensitivity by relabeling. Legacy candidates without a domain remain organization-scoped for compatibility and must be reviewed conservatively. Only curated organization knowledge_hint records update governance HINTS.md.

Example: `pnpm mission memory-approve <ID> --knowledge-domain organization --curation-json '{"title":"...","summary":"...","content":"...","evidence_refs":["active/missions/public/<ID>/evidence/distillation.md"]}' --note "Selected reusable operating lesson"`. When a public mission is archived before promotion, review resolves this stable public-mission evidence reference against its archive location.

When curating rework or change-driven lessons, stewards may optionally tag the root cause (`environment_change`, `operational_learning`, or `initial_requirement_defect`) so `initial_requirement_defect` findings feed back into Alignment checklists and hearing templates (advisory by default; opt-in strict per tenant or project policy — see [AI-Era Requirements Governance Playbook](../../orchestration/ai-requirements-governance-playbook.md)).

### Product lessons ship inside the code PR

For repository work, distillation and product-domain promotion happen **before** the PR, not after it, so the lesson is versioned, reviewed and reverted together with the code it describes:

1. `verify` → `distill` before opening the PR (verify does not require the delivery task).
2. `memory-approve <candidate_id> --knowledge-domain product --approval-channel pr_review --curation-json '...'` — the PR reviewer, not the implementer, is the steward for this candidate.
3. `memory-promote <candidate_id> --target-root <feature worktree>` writes the record into the PR branch (the queue stays in the mission's checkout); the record carries `source_branch` / `source_commit`. Commit it with the regenerated knowledge index.
4. Declare every mission candidate in the PR body's `## Knowledge` section (`promoted` / `rejected` / `routed` / `none`). `pnpm kyberion pr create` refuses the PR while a candidate is unresolved or undeclared, while a promoted record is missing from the diff, or when the diff adds files under `knowledge/confidential/` or `knowledge/personal/`. For a mission worktree, `memory-promote-pending --mission <ID> --target-root <worktree>` promotes only that mission's `pr_review` product candidates; `--target-root` to another worktree requires `--approval-channel pr_review`.
5. After merge and `git fetch origin main`, `finish` ratifies each `pr_review` candidate by confirming its record exists on `origin/main` (`ratified_at`, `ratified_commit`). A record the PR review dropped is closed with `memory-reject`.

The mission checkout (where the ledger, queue and audit chain live) must run code at least as new as this flow — its schemas resolve from that root — see [cross-worktree-governance-lessons](../../orchestration/cross-worktree-governance-lessons.md). Organization and personal lessons never enter a repository PR; route them with the flow above. Lessons that surface only after merge go in a small follow-up PR.

## Constraints

- **Runtime Temp Purge**: MUST physically delete transient data from governed runtime temp paths such as `active/shared/tmp/` when the mission or review flow requires cleanup.
- **Evidence Preservation**: Retain structured execution logs and `mission-state.json` in the mission evidence folder.
- **Intel First**: Do not skip the distillation step; learnings are more valuable than code.

## Physical Enforcement

At mission completion, the agent MUST execute the finalization protocol.

- **Command**: `node dist/scripts/mission_controller.js finish <MISSION_ID>`
- **Validation**:
  - Automatic purging of governed runtime temp files.
  - Archiving the mission directory to `active/archive/missions/`.
  - Transitioning through `completed` before archive.
  - Verifying `mission-state.json` `git.latest_commit` matches the mission repository HEAD before finalization.

---

_Status: Mandated by AGENTS.md_
