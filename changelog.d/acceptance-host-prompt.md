---
category: Security
---

- **Acceptance verdicts in a person's name need that person's Allow** — inside an agent session, `kyberion done …` and `kyberion goal …` with `--decided-by user:<id>` now record the named human only when the person allowed that exact statement in the host's own permission dialog. The Claude Code PreToolUse hook shows a card with the mission, the verdict or condition, the note and the person, and records a ticket (`acceptance_host_prompt`) for the statement's digest. The CLI checks for a fresh, unused ticket from the same host session and marks it used. Without one, the CLI refuses with `[APPROVAL_HUMAN_PROOF_REQUIRED]`. Drop `--decided-by` to record a relayed verdict instead. Commands run from the person's own terminal are unchanged.
