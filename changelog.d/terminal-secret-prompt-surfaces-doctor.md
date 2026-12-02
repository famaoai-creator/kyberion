---
category: Added
---

- **Terminal password prompts are pauses; `terminal doctor`; `surfaces doctor`** — a `terminal-actuator` poll that ends at a password-class prompt returns `awaiting_human_actuation` (`pause_kind: secret_prompt`) and keeps the PTY session alive. `write` accepts `secret_channel_id` (take-once side-channel staged by `pnpm terminal secret-stage`) or `secret_handle_id` (sealed material scoped to `terminal-pty`), so the typed value never rides params, poll output or audit. `pnpm terminal doctor [--json]` reports daemon pidfile, socket and ping as `ok | warn | fail`. `pnpm surfaces doctor [--surface slack|imessage] [--json]` reports Slack and iMessage binding, connection and allowlist on the same scale.
