---
category: Added
---

- **`pnpm kyberion why` / `pnpm kyberion explain`** — `why "<reason>"` records, in one line and at the moment of the decision, why an agent (or person) chose something; it goes into the existing audit chain (`agent.rationale`) and attaches to the only active mission unless `--mission` says otherwise. `explain [today | 2h | 1d | <MISSION_ID>]` turns the audit chain and mission state into one account: what was asked, the decisions and their reasons, what was done (tool calls, files changed), each mission's goal, acceptance and recent events, and what is still open. Plain text by default, `--json` for agents; tenant-bound audit entries are left out. Part of the harness accountability kernel (P2).
