---
category: Added
---

- **`pnpm kyberion goal` / `pnpm kyberion done`** — `goal "<condition>"` records what "done" means in the requester's own words as the mission's acceptance criterion (verified by `human_acceptance`); an agreed condition is never replaced here (use `pnpm mission scope-approve`). `done ok|tweak|redo|no` records the requester's verdict (`accepted`, `accepted_with_edits`, `reworked`, `rejected`) on the mission; name the human with `--decided-by user:<id>`, otherwise the verdict is recorded as `relayed`. Silence is never acceptance: `kyberion now` and `kyberion explain` show delivered work as waiting for a verdict, then `silent` after three days, and ask for one. Part of the harness accountability kernel (P3).
