---
category: Fixed
---

- **personal pipeline trust remediation path** — the chronos `[TRUST_REQUIRED]` message for personal pipelines now includes the required `KYBERION_BASE_ROLE=sovereign` operator attestation; without it the documented remediation command fails with `ROLE_VIOLATION` (Sovereign Sanctuary gates personal paths to authorized roles), so the schedule failure was unrecoverable by following the message.
- **`exposure-check-quarterly` joins the sovereign schedule allowlist** — the pipeline reads tenant profiles cross-tenant (a sovereign-grade operation) and failed with a sanctuary error on every scheduled run; verified passing when run with the sovereign execution context. Takes effect once the daemon runs with the operator's sovereign attestation (`--forward-env KYBERION_BASE_ROLE` at install).
