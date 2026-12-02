---
category: Added
---

- **Browser interaction, destructive desktop actions and ingress exposure can run under a charter** — new delegable decision types `browser_interactive`, `desktop_destructive_action` and `ingress_expose` (Concierge charter form, or `pnpm kyberion charter propose --decision …`). When the scope's active charter names one, `requireApprovalForOp` offers that charter to the approval gate, which decides inside it (ledger, stop, hardened-policy refusal); otherwise the request goes to a human as before. Destructive desktop actions are irreversible, so the charter must name them; ingress exposure is reputational class C, so it is delegated only when the charter's reputational limit allows C. Secrets, authority grants, policy and vault writes are never offered a charter.
