---
category: Added
---

- **Decide approvals in Cursor's own permission prompt** — `.cursor/hooks.json` registers a fail-closed `beforeShellExecution` hook for `kyberion approvals --approve|--deny <id>` only. The hook records the same host-prompt ticket as the Claude Code adapter, keyed to the Cursor conversation (`cursor:<conversation id>`), and answers `ask` with the approval card. The CLI accepts the decision as `host_permission_prompt` (A2) only against a fresh ticket for the same request, decision, conversation and presented digest; allowlists, auto-run, earlier approvals and a chat "yes" create no ticket. Passkey-only (A3) requests still need Concierge. Whether Cursor always shows `ask` to a person in auto-run mode and in cloud agents is not yet confirmed.
