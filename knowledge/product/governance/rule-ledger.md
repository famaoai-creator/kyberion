---
title: 'Rule Ledger: what enforces each operating rule, and the advisory budget'
tags: [governance, rules, gate, enforcement, retirement, budget]
last_updated: 2026-12-05
role_affinity: [planner, implementer, reviewer]
runtime_stages: [alignment, execution, review]
---

# Rule Ledger

A rule that nothing checks is followed only when an agent happens to read it. As rules
accumulate, every unchecked rule makes the others less likely to be read. The ledger makes
that cost visible and bounded.

[`rule-ledger.json`](./rule-ledger.json) has one entry per bold-lead-in bullet in AGENTS.md
§1 (Invariants) and §2 (Defaults). Each entry names what enforces the rule in `enforced_by`:

| Ref                 | Meaning                                        | Class      |
| ------------------- | ---------------------------------------------- | ---------- |
| `ci-gate:<id>`      | a gate in `ci-gates.json`                      | `gate`     |
| `test:<path>`       | a `*.test.ts` file CI runs                     | `gate`     |
| `lint:<rule>`       | an ESLint rule set to `error` or `warn`        | `gate`     |
| `shell-policy:<id>` | a shell-command-policy deny rule               | `runtime`  |
| `module:<path>`     | a module that refuses the violation at runtime | `runtime`  |
| _(none)_            | nothing enforces it                            | `advisory` |

The class is derived from the refs and never declared. Set `coverage: "partial"` when the
refs enforce only part of the rule, and say in `advisory_reason` what is not enforced and
why. An advisory rule always needs `advisory_reason`.

## What the `rule-ledger` gate checks

- Every rule in the source sections has exactly one entry, and every entry still points at a rule.
- Every ref resolves: the gate, test, lint rule, shell-policy rule or module exists.
- The number of advisory-only rules does not exceed `budget.max_advisory`.

It also prints two ratios (rules enforced at least in part, and rules enforced in full) and lists **retirement candidates**: advisory rules whose
`last_reviewed` is older than `budget.review_horizon_days`. Candidates are a report and do not fail the gate.

## Adding or changing a rule

1. Write the rule in AGENTS.md.
2. Add its ledger entry. If something enforces it, name it. If nothing does, write the reason.
3. If the advisory budget is full, choose one of:
   - add a check for an existing advisory rule;
   - retire an advisory rule;
   - raise `max_advisory` in the same diff, where the reviewer sees the cost.

## Reviewing a retirement candidate

Decide one of three outcomes:

- **Keep it:** set `last_reviewed` to today.
- **Enforce it:** add a ref and drop `advisory_reason`.
- **Retire it:** remove the rule from AGENTS.md and from the ledger.

A rule that nobody can explain how to check, and that nobody has missed, should be retired.

## Governed-path bypasses

Some commands are allowed but have a governed equivalent, for example `gh pr create` instead of
`pnpm kyberion pr create`. They are listed in `governed_paths` in
[`shell-command-policy.json`](./shell-command-policy.json). A match never changes the shell verdict.

The `governed-path-bypass` learning-signal source reads completed agent shell commands from the
audit chain and clusters matches by rule id. The command text stays in the audit store. Three or
more bypasses become a hint addressed to the owner of the governed path: the path is being avoided,
so find out what makes it costlier and fix it. Do not answer a bypass cluster with a deny rule.

The signal undercounts. It sees only hosts whose hooks record shell commands (Claude Code and
Devin today), the hook keeps the first 300 characters of a command, and a matching line inside a
heredoc body counts as a command. Read cluster sizes as a rough measure, not an exact count.
