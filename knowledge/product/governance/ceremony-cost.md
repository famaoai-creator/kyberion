---
title: 'Ceremony Cost: how much of an agent session goes to governance'
tags: [governance, ceremony, metrics, retrospective, cost]
last_updated: 2026-12-05
role_affinity: [planner, reviewer]
runtime_stages: [review]
---

# Ceremony Cost

Governance is worth its cost only while the cost is known. The mission retrospective reports
`ceremony_cost` next to `evidence_timing`. It shows how much of the agent's session time went to:

- **ceremony**: governance bookkeeping that produces no deliverable;
- **verification**: checks that can prove the deliverable wrong;
- **work**: everything else.

## How it is measured

- **Source:** completed agent tool calls in the audit chain (`claude_code_tool` rows from the
  session hooks), between the mission's first and last history events.
- **Time:** each call is credited with the gap since the previous call, capped at `idle_cap_ms`
  (10 minutes). A person stepping away does not count as hours of work.
- **Classification:** [`ceremony-cost-policy.json`](./ceremony-cost-policy.json) classifies each
  shell command, and the first matching category wins. Non-shell tools (Edit, Write, Read) are work.

| Category            | Kind         | Examples                                               |
| ------------------- | ------------ | ------------------------------------------------------ |
| `mission-lifecycle` | ceremony     | `pnpm mission kickoff / record-evidence / review-task` |
| `accountability`    | ceremony     | `pnpm kyberion now / goal / done / why / charter`      |
| `session-baseline`  | ceremony     | `pnpm pipeline --input pipelines/baseline-check.json`  |
| `pr-readiness`      | ceremony     | `check:docs-impact`, `kyberion pr body`, index regen   |
| `gates-and-tests`   | verification | `pnpm check`, `typecheck`, `vitest`, `gh pr checks`    |

## Reading the number

- **It is an estimate.** A credited gap includes the agent's thinking before the call, so the
  first call after a long pause carries that pause, up to the cap.
- **Only some hosts are seen.** The numbers cover hosts whose hooks record tool calls (Claude Code
  and Devin today). Concurrent sessions in the same checkout share the window.
- **First measurement.** A development session on 2026-12-04 (225 tool calls) spent about 13% on
  ceremony, 29% on verification and 58% on work. Use it as a baseline, not a target.

A ceremony share that grows across missions is a reason to make the governed path cheaper (compare it with governed-path bypass hints). It is not a
reason to skip the step.

## Changing the categories

Edit `ceremony-cost-policy.json`. Patterns must compile under the shell policy's safe-regex subset:
no nested repetition, so write `^pnpm(?:\s-s)?\s+mission` rather than `^pnpm\s+(?:-s\s+)?mission`.
`libs/core/governance/ceremony-cost.test.ts` fails on a pattern that does not compile.
