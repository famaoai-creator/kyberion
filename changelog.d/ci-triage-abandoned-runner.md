---
category: Fixed
---

- **CI failure triage** — a `needs.<job>.result` echo of `=abandoned` or `=cancelled` (e.g. `build-and-smoke=abandoned` in the `cross-os-result` summarize log) now classifies as `infra` with the exact runner-never-assigned diagnosis (`gh api …/jobs/<job-id>` → empty `runner_name`) and the job-scoped re-run command (`gh run rerun --job <job-id>`), instead of falling through to `unknown`. `WRITING_TESTS.md` now states the general rule that every `@agent/core` import resolves `libs/core/dist` — rebuild after editing core sources before trusting a local test run.
