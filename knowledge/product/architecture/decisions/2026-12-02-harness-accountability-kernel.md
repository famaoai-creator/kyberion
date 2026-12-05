---
title: Harness accountability kernel — charter, explained result, human acceptance
tags: [architecture, decision, harness, autonomy, accountability, charter, result, outcome]
concepts: [accountability-charter, result, outcome]
last_updated: 2026-12-06
---

# Harness accountability kernel

The harness stops asking "what does the human do (approve)?" and asks "what does the agent get the human to do?". The agent autonomously (1) gets an accountable human to take responsibility, (2) can explain what it did and why, and (3) delivers results the human accepts. Plan and migration: [HARNESS_ACCOUNTABILITY_KERNEL_DESIGN](../../../../docs/developer/improvement-plans-2026-12/HARNESS_ACCOUNTABILITY_KERNEL_DESIGN_2026-12-02.ja.md). The owner accepted D1–D5 on 2026-12-02.

## D1 — One human-friendly entry, structured on request

The agent's single pre-work call is `kyberion now`. Its default output is short plain language in the operator's locale, readable by the human who types it: who is responsible, what the agent may do now, the current goal and its acceptance condition. `--json` returns the same facts for agents. Companion verbs follow the same rule: `kyberion why "<reason>"` records a decision rationale, `kyberion explain [today | <duration> | <work-id>]` renders the explanation, `kyberion goal "<condition>"` records the acceptance condition, and `kyberion done ok|tweak|redo|no` records the acceptance verdict.

## D2 — No charter or no identity means safe mode, not a halt

When no accountability charter covers the work, or the identity is not yet onboarded, the agent continues in safe mode: reads, reversible changes, no external effects and zero spend. Anything else becomes an escalation. Baseline `needs_onboarding` follows the same rule for read-only and reversible work. Hard gates and runtime floors are unchanged.

**Light lane (2026-12-05).** `kyberion now` also reports a work lane (`lane`, `lane_reasons`; `libs/core/governance/work-lane.ts`). The lane is `light` only when all of these hold:

- **Public tier.** No tenant is bound in the environment, the persisted scope or the execution scope, and the process tier is public. No active mission is confidential, personal or tenant-bound; that includes a mission whose state cannot be read under a non-public tier directory and a `MISSION_ID` that does not resolve to a public mission.
- **Narrow charter.** A person-scope charter signed on a surface is in force. An agent-relayed charter never qualifies. The narrow envelope has:
  - no external effect, external or manifest operation, or outside information flow;
  - zero spend per action and per day;
  - no irreversible action (`allow`, or `named_actions_only` with a named action);
  - public data only;
  - no override of the decision-rights matrix;
  - delegated decisions only for reversible internal decision types;
  - no tripwire hit.
- **No mandatory trigger** applies.
- **No escalation.** The window starts at the later of the latest surface-signed person-charter signature and 24 hours ago, and the audit chain records nothing that escalates in it: a tier-guard tenant-scope denial or brokered access, a denied file write, a tenant-bound entry, any non-loopback egress request, or any approval-gate decision other than "no approval required".

Otherwise the lane is `full`, which is also the result when the facts cannot be read. Responsibility still comes only from the charter, never from the login.

In the light lane, accumulation triggers alone do not promote work to a mission (`light-lane-accumulation-pass-through` in `work-scope-policy.json`). Mandatory triggers, the catalog floor and approval-required work still promote. The decision input `lightLane` is set only by an internal caller that evaluated the lane on the server; it is never read from runtime context or a request. With no active mission, `goal` and `done` record a session-scoped condition and verdict in the audit chain, tied to the agent host session. A session verdict needs an earlier session condition, and `explain` shows the current session's records. D3 is unchanged: an agent-reported verdict is recorded as `relayed`, and silence is not acceptance.

## D3 — Silence is not acceptance

The acceptance verdict is one of `accepted`, `accepted_with_edits`, `reworked`, `rejected` or `silent`. `silent` is recorded when the window elapses without a verdict and is never counted as acceptance.

**Conversational capture.** When the person states a condition ("テストが通ったら完了", "done when …") or a verdict ("LGTM", "やり直して") in an ordinary prompt, the prompt hook keeps it as an unconfirmed _candidate_ in the audit chain (`acceptance_candidate`). Detection is deterministic and conservative: it uses literal phrase lists from `acceptance-candidate-policy.json` and makes no model call. Questions, quotes, code and long prompts never match, and a verdict matches only a short prompt that is a phrase clearly judging delivered work. A verdict is captured only when its target is waiting for one (the one delivered mission checked by `human_acceptance` with no verdict yet, else a session condition with no verdict) and no other candidate for that target waits for confirmation, so the person's "OK" to the confirmation question never becomes a verdict. A newer candidate replaces only an older one of the same kind. Provenance is best-effort: only rows under a session-hook agent id count. The hook stores only the candidate's words, capped, and no words when the work is not public. A candidate records, grants and decides nothing. `kyberion now` asks one confirmation question. Only `goal|done --confirm-candidate <id>` makes the candidate official, through the existing writers and with the same `--decided-by` authority (host dialog for a named human, or an explicit `relayed`). Each candidate is used once, and `--reject-candidate` dismisses it. A candidate left unconfirmed expires after 30 minutes. `explain` lists it as captured, not confirmed — silence still is not acceptance.

**Lessons confirmed with the verdict.** `done … --lessons-used <n>[,<n>…]|none` also records which past lessons prompt-time recall showed the session helped (corporate-memory-loop §7.9). The authority is the verdict's: the host dialog shows one extra line built from the lessons' titles, the ticket's digest covers the flag, and the ticket also stores the digest of the exact lesson set the card showed. The CLI records lessons only against that digest; a card that showed another set, or none, makes it refuse the whole command and leave the ticket unclaimed. Allow confirms the verdict and the lessons together. Deny or silence records nothing. `--decided-by relayed` with `--lessons-used` is refused, because a lesson counts as used only when a person says so. An agent's own report stays in the separate worker-report channel. Residual risk: outside an agent session the CLI cannot see a dialog, so `--decided-by` there rests on the agent detection (`detectCliAgentPrincipal`); `--lessons-used` additionally needs an interactive terminal (stdin a TTY), but a plain verdict does not, and a process that hides its agent markers and fakes a TTY is not stopped — it stays visible in the audit chain.

## D4 — Person-scope charters are in scope

The migration's charter phase includes person-scope charters, alongside tenant-scope charters.

## D5 — Extend existing concepts instead of adding parallel ones

- **Accountability Charter** is registered as a concept (`accountability-charter`, transitioning): the decided target is the default delegation boundary of the harness, with approval redefined as escalation outside it.
- The plan's "Account" is **not** a new concept. It extends [Result](../../../../docs/GLOSSARY.md#result) — already "the user-facing account of an outcome" — with rationale recorded at decision time and a projection over a time window or work item.
- The plan's "Acceptance" is **not** a new concept. The condition is an [Outcome](../../../../docs/GLOSSARY.md#outcome) success criterion in the requester's own words, verified with the existing `human_acceptance` method (`libs/core/task/outcome-contract.ts`); the verdict is recorded on the Result.

## Invariants kept

The charter never grants authority and widening is never retroactive. An operation without charter vocabulary is not permitted by default. Hard gates and runtime floors cannot be passed by a charter or a veto window. Approvals and veto windows stay bound to payload and effect. A halt blocks elapsed veto windows. Cross-tenant access stays deny-unless-brokered and audited. An agent never writes an approval record in its own name. The existing tests for these invariants are the migration gate.
