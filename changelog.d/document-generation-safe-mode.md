---
category: Changed
---

- **Document generation no longer asks for approval inside a sealed sandbox** — `runApprovedClaudeDocumentTask` skips the per-run `claude:document_generation` approval only when a fully enforced sandbox is active (read-only or workspace-write, no network); the run is recorded as an `agent.rationale` entry that `kyberion explain` shows. Without such a sandbox the Claude CLI agent runs unrestricted, so the approval stays.
