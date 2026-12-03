---
category: Added
---

- **devin-cli hosted tools (MCP connectors)** — the devin reasoning backend now exposes hosted tools — the MCP servers of the operator's devin configuration — through the shared `listHostedTools` / `invokeHostedTool` / `handlesHostedTool` contract, matching claude and cursor. Tool discovery uses one headless run whose transcript is verified through its ATIF export; invocation runs inside a per-call PreToolUse hook guard that admits only the one concrete MCP call with verbatim arguments and hard-blocks every other tool.

Two platform facts established by live probes and encoded in the design: print-mode runs ignore permission `deny` rules (the hook guard is the enforcement layer), and an MCP tool without a matching permission `allow` is auto-rejected as an unanswerable prompt (the per-call config carries exactly one allow). A tenant-bound launch exposes no operator tools, as with the other providers.
