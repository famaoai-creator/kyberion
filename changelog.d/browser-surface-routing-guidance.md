---
category: Changed
---

- **Approval denials now say how to get a human decision** — the `[HUMAN_REQUIRED]` message from the approval gate names the routes that work outside a non-interactive boundary: `pnpm kyberion approvals --approve <id> --new-window` for a created request, the operator's own terminal, a signed-in Concierge/Chronos session, or a project-trust manifest / delegated grant for recurring work.
- **`browser control` waits print the agent-friendly path** — `pnpm kyberion browser control open` still prints the approval command, and now notes that agent CLIs should append `--new-window` so the OS opens a terminal for the person. The verb usage block documents the same.
- **Action playbook routes browser work before ADF** — the web-page row and a new "Browser surface" section steer agent-driven browsing to `pnpm kyberion browser control` first (raw ADF envelopes hit the egress gate in agent sessions and project-trust approvals bind to terminal runs). `AGENTS.md` carries the same pointer.
- **Playground learned its own traps** — `pnpm playground --help` documents the agent-surface choices (browser control vs. raw ADF, approval-free GET fetch, per-invocation PTY sessions), and the `--emit-adf` next-steps card appends `--new-window` to the approve command so agent CLIs route to a real human terminal. `actuator-agent-usage.md` gained a "Boundaries that ask for a human" table plus the two record/session traps, backed by a new dogfood report (`playground-usability-dogfood-report.md`).
