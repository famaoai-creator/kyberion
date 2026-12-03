---
category: Fixed
---

- **`pnpm mission start <ID> --goal … --success-condition …` after `mission create`** — the goal and success condition were silently dropped, leaving the generic outcome contract and no intent baseline for the drift gate. Start now records them when the mission has no agreed goal yet (history event `INTENT_BASELINE`, user provenance for the drift gate). An existing agreed goal is never overwritten from `start`; it warns and points to `pnpm mission scope-approve`.
