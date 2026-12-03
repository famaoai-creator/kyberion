---
title: Harness accountability kernel — charter, explained result, human acceptance
tags: [architecture, decision, harness, autonomy, accountability, charter, result, outcome]
concepts: [accountability-charter, result, outcome]
last_updated: 2026-12-02
---

# Harness accountability kernel

The harness stops asking "what does the human do (approve)?" and asks "what does the agent get the human to do?". The agent autonomously (1) gets an accountable human to take responsibility, (2) can explain what it did and why, and (3) delivers results the human accepts. Plan and migration: [HARNESS_ACCOUNTABILITY_KERNEL_DESIGN](../../../../docs/developer/improvement-plans-2026-12/HARNESS_ACCOUNTABILITY_KERNEL_DESIGN_2026-12-02.ja.md). The owner accepted D1–D5 on 2026-12-02.

## D1 — One human-friendly entry, structured on request

The agent's single pre-work call is `kyberion now`. Its default output is short plain language in the operator's locale, readable by the human who types it: who is responsible, what the agent may do now, the current goal and its acceptance condition. `--json` returns the same facts for agents. Companion verbs follow the same rule: `kyberion why "<reason>"` records a decision rationale, `kyberion explain [today | <duration> | <work-id>]` renders the explanation, `kyberion goal "<condition>"` records the acceptance condition, and `kyberion done ok|tweak|redo|no` records the acceptance verdict.

## D2 — No charter or no identity means safe mode, not a halt

When no accountability charter covers the work, or the identity is not yet onboarded, the agent continues in safe mode: reads, reversible changes, no external effects and zero spend. Anything else becomes an escalation. Baseline `needs_onboarding` follows the same rule for read-only and reversible work. Hard gates and runtime floors are unchanged.

## D3 — Silence is not acceptance

The acceptance verdict is one of `accepted`, `accepted_with_edits`, `reworked`, `rejected` or `silent`. `silent` is recorded when the window elapses without a verdict and is never counted as acceptance.

## D4 — Person-scope charters are in scope

The migration's charter phase includes person-scope charters, alongside tenant-scope charters.

## D5 — Extend existing concepts instead of adding parallel ones

- **Accountability Charter** is registered as a concept (`accountability-charter`, transitioning): the decided target is the default delegation boundary of the harness, with approval redefined as escalation outside it.
- The plan's "Account" is **not** a new concept. It extends [Result](../../../../docs/GLOSSARY.md#result) — already "the user-facing account of an outcome" — with rationale recorded at decision time and a projection over a time window or work item.
- The plan's "Acceptance" is **not** a new concept. The condition is an [Outcome](../../../../docs/GLOSSARY.md#outcome) success criterion in the requester's own words, verified with the existing `human_acceptance` method (`libs/core/task/outcome-contract.ts`); the verdict is recorded on the Result.

## Invariants kept

The charter never grants authority and widening is never retroactive. An operation without charter vocabulary is not permitted by default. Hard gates and runtime floors cannot be passed by a charter or a veto window. Approvals and veto windows stay bound to payload and effect. A halt blocks elapsed veto windows. Cross-tenant access stays deny-unless-brokered and audited. An agent never writes an approval record in its own name. The existing tests for these invariants are the migration gate.
