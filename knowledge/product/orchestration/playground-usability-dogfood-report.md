---
title: Playground & approval-boundary usability dogfood report
category: Orchestration
tags: [playground, actuator, approval, dogfood, agent-ux, browser-actuator, report]
importance: 7
last_updated: 2026-11-28
role_affinity: [ecosystem_architect, implementer, operator]
phase_affinity: [execution, review]
---

# Playground & approval-boundary usability dogfood report (2026-11-28)

An external agent (Devin CLI) was asked to "browse Amazon's sale and find
recommendations" with no prior Kyberion experience, then exercised
`pnpm playground`, `pnpm pipeline`, `pnpm kyberion approvals` and
`pnpm kyberion browser control` end to end. This records where it stumbled and
what was changed as a result.

## What the agent actually did

1. Wrote a raw browser-actuator ADF envelope → `browser:goto` denied:
   `[HUMAN_REQUIRED]` (agent sessions have `humanPresence: false`).
2. `pnpm kyberion project-trust request <envelope>` → Run Manifest printed
   (clear, reviewable; also caught a screenshot written outside the run's
   storage partition and named the fix).
3. Tried `pnpm kyberion approvals --approve <id>` itself → refused:
   `[APPROVAL_HUMAN_PROOF_REQUIRED]` — approval decisions are human-proofed;
   the session marker is detected.
4. `approvals --approve <id> --new-window` → macOS opened a real Terminal
   window; the human typed the code there. Approval recorded.
5. `pnpm pipeline --input <adf> --project-trust-approval <id>` → **still
   denied** — project-trust approvals bind to _terminal runs_, not agent-run
   executions. The manifest said so; the error did not.
6. `pnpm kyberion browser control open <url>` → waited for a request; human
   approved via a second `--new-window` → real browser tab opened; Side Panel
   "connect this tab" granted `amazon.co.jp` once → navigate/click/snapshot
   then ran with **zero further asks** (sale data extracted).
7. Playground tour: `--list/--describe/--check` across ~10 actuators;
   `--record` + `--emit-adf` completed cleanly for four free (read-only) ops;
   `network-actuator fetch` GET ran approval-free; `web_search` degraded
   gracefully (`provider: unconfigured` + actionable hint); `terminal spawn`
   reported `created` with no daemon running — session did not persist.

## Findings

**Worked as designed (keep):**

- Every denial named the legal path forward except where noted below; the
  partition violation came with the exact correct path.
- `--new-window` is the right answer to "the human isn't at this terminal" —
  proof unchanged, agent cannot read or type the window.
- `fetch` GET being approval-free while `browser:goto` is gated is a correct
  line: the gate follows the credentialed session surface, not egress itself.
- Per-origin grant is a genuine once-then-flow boundary.
- The emit-adf → trust → pipeline → promote ladder is well-formed.

**Fixed in this change:**

- `[HUMAN_REQUIRED]` had no next-hint — now names the four exits
  (`--new-window` for a created request, operator terminal, Concierge/Chronos,
  project-trust/delegated grant for recurring work).
- `browser control` approval wait and `--emit-adf` next-steps card printed
  `approvals --approve <id>` verbatim — a command that is _refused_ inside an
  agent session. Both now point at `--new-window`.
- `action-playbook.md` described browser work as Playwright/ADF only; a
  "Browser surface" section now routes agent-driven browsing to
  `browser control` first, with the situation→surface table. `AGENTS.md`
  carries the same pointer; `actuator-agent-usage.md` gained the boundary
  table.

**Open defects / gaps (not fixed here):**

- `terminal-actuator spawn` returns `status: created` when the terminal
  daemon is not running; the session then does not exist for `poll`. Should
  fail or warn at spawn (`pnpm terminal status` check).
- `--record` cannot capture steps that fail only on approval — a browser ADF
  is unassemblable by recording inside an agent session (chicken-and-egg).
  Consider recording approval-denied steps as unverified, or a
  `--record --synthetic` mode that skips execution.
- `pnpm pipeline` on a terminal-approved ADF fails in an agent session with
  the generic `[HUMAN_REQUIRED]` rather than "approval exists but is bound to
  terminal runs" — the diagnostic loses the bound-approval fact. (Partially
  mitigated by the enriched next-hint.)
- `pnpm kyberion browser run --adf` documented in `examples/README.md` does
  not exist in the current CLI (`browser control` only) — stale doc or a
  missing verb.
- Playground `--search` matches op names only, not descriptions.
- Audit-floor noise (separate finding from the same session): one test
  fixture generated ~28k `tenant.scope_violation` denials into the production
  audit chain in two days, drowning the real signal; synthetic worker-events
  files sit on the live floor. Test traffic should not share the production
  chain.

## Design note

The cold-start floor is heavy _by design_ — undeclared work defaults to
`approve`. After one human attestation (`--new-window`) and one origin grant,
the same browsing ran free. The friction is front-loaded declaration, not
per-step asks; HOTL autonomy tiers (`auto/notify/approve`, veto windows) are
the intended continuation of this direction.
