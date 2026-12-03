---
category: Changed
---

- **Organization SOP learnings can be promoted under a tenant charter** — a scoped (confidential) SOP candidate no longer needs a per-candidate human approval when a tenant owner or approver has signed an organization charter that names the delegated decision `learning_promotion`. `pnpm organization doctrine issue` skips opening the review and `publish` decides under the charter. The proof (`charter:<id>`) is the charter ledger entry bound to the exact payload and destination; it is re-verified on every read, including the signer's current tenant role and the charter's validity window. Without such a charter the human review path is unchanged, and public-tier promotion always stays human.
