---
category: Added
---

- **Light lane for low-risk solo work** — `pnpm kyberion now` reports `lane` (`light` or `full`) and `lane_reasons`, plus one line in the plain-text output. The lane is `light` only when all of these hold:
  - no tenant is bound (environment, persisted scope or execution scope) and the process tier is public;
  - no confidential, personal, tenant-bound or unreadable mission is active (missions are classified by the configured mission roots, including `knowledge/personal/missions`);
  - a narrow person-scope charter signed on a surface is in force: no external effects or operations, zero spend, no irreversible action, public data only, and no decision-rights override (agent-relayed charters never qualify);
  - the audit chain has no escalation since the later of the charter signature and 24 hours ago (a tier-guard denial, a tenant-bound entry, any non-loopback egress, or any approval-gate decision other than "no approval required").

  Otherwise the lane is `full`. In the light lane, accumulation triggers alone no longer promote work to a mission: `work-scope-policy.json` 1.1.0 adds `light-lane-accumulation-pass-through`. The `lightLane` decision input is set only by internal callers and is never read from runtime context. Mandatory triggers, the catalog floor and approval-required work still promote.

- **`goal` / `done` without a mission in the light lane** — they record a session-scoped acceptance condition and verdict in the audit chain (`session.acceptance_condition`, `session.acceptance_verdict`), tied to the agent host session. The same `--decided-by` host-dialog rule applies, and the ticket is now marked used before the record is written. A session verdict needs an earlier session condition, and a verdict without a named human is `relayed`. `kyberion explain` lists the current session's records and reports a session condition that has no verdict. In the full lane the "no active mission" error now explains how to start a mission.
- **Known follow-ups** —
  - The host-dialog ticket is claimed before the record without the audit-chain lock, so a narrow race between two processes on one ticket remains.
  - The dialog card still says "the only active mission, or this session" instead of naming the resolved target.
  - No caller computes and passes `lightLane` on the server yet.
  - Pre-existing review items L5–L7 are not addressed here.
