---
category: Fixed
---

- **A charter naming `desktop_destructive_action` now takes effect** — the procedure dispatcher, the only caller of the desktop destructive-action gate, called the approval gate directly without a charter, so every destructive desktop step (for example `app_quit`) asked a human even when the tenant's signed charter named it. It now goes through `requireApprovalForOp`, which offers the gate the charter for the current scope, like the other charter-delegable risky operations.
