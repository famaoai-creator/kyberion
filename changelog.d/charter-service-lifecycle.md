---
category: Added
---

- **Service start / stop / restart can run under an accountability charter** — a new delegable decision type `service_lifecycle` (Concierge charter form, or `pnpm kyberion charter propose --decision service_lifecycle`). When the scope's active charter names it, the task session no longer asks to confirm each start/stop/restart of a named service: the charter gate decides and records it in the charter ledger, and a stop halts it. Without such a charter the confirmation stays. `approval-policy.json`: the `service-mutation` rule now also names the `start-service` / `stop-service` / `restart-service` intents, so they resolve to that charter-eligible rule instead of the generic dangerous-deploy fallback.
