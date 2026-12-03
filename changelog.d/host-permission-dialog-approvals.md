---
category: Added
---

- **Decide approvals in the agent host's permission dialog** — when an agent runs `pnpm kyberion approvals --approve|--deny <id>` inside Claude Code, the Kyberion hook shows the request (title, summary, requester, presented digest) in Claude Code's own permission dialog, which the model cannot answer. If the person taps Allow, the decision is recorded as the owner with the new `host_permission_prompt` auth method (A2, the same strength as a signed-in Concierge session). It works from a cloud session where Concierge is unreachable. The CLI and the approval store accept it only against a fresh ticket the hook recorded for the same request, decision, host session and presented digest. Passkey-only (A3) requests still need Concierge.
