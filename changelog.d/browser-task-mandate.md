---
category: Added
---

- **Browser task mandate** — one human approval covers a fixed set of exact origins, optional payees and an amount ceiling for a task (`pnpm kyberion browser control mandate request|status|revoke|open|follow`), so the operator no longer approves each origin separately. Each origin still gets its own single-origin control session, and the mandate expires after a short TTL (`financial_strict` is shorter). Side Panel 「委任サイトを一括許可」 requests Chrome host access for all listed origins at once; approval itself stays in the terminal. See [browser-task-mandate](knowledge/product/architecture/browser-task-mandate.md).
