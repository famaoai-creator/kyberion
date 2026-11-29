---
title: Playground R3 — unattended trust requests, description search, honest check errors, error dedup
type: fix
area: cli
---

Round-3 LLM-agent usability fixes in `pnpm playground`, from a re-verification
pass over the R1+R2 work on the production path:

- **`--emit-adf --request-trust` no longer walks agents into the runner-binding
  trap.** The request it opens stays attended-bound by default (least
  privilege), and the next-steps card now names the binding
  ("binds to terminal runs only — an agent-side run of step 2 will be denied").
  A new `--allow-unattended` flag passes through to `requestPipelineFileTrust`,
  so the opened request can cover unattended runs — verified live: the request
  shows `UNATTENDED RUNS ENABLED`. Without `--request-trust` the flag fails
  fast.
- **`--search` matches descriptions**, not only actuator ids and op names.
  `--search diagnostics` reaches system-actuator; `--search screenshot` still
  narrows correctly.
- **`--check` / `--dry-run` validation errors carry the same
  `--describe --json` hint** the live path throws — no more raw AJV output with
  no next step.
- **Approval-boundary diagnostics no longer echo ~5×.** The catch path prints
  one primary diagnostic line (the `| next:` line when a boundary signature
  matches) and points at `--json`/result fields for full child output; repeated
  identical child stderr lines are collapsed for other failures. A gated run
  now prints the diagnostic twice (primary + the standard failure line) instead
  of five times.
- **`--sessions` marks sessions containing gated steps** (`(N gated — never
executed)`), so never-executed steps are visible without `--show` per
  session.

Reference: MSN-AGENT-USABILITY-R3-20261129.
