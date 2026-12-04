---
category: Added
---

- **Ontology revisions and asset-ledger reviews can be decided under a charter** — when a tenant charter names `learning_promotion`, `requestOntologyRatification` decides the revision under the charter and returns `charter:<id>`. `ratifyOntologyDraft` publishes with that reference, and every read checks the charter ledger, the charter's validity window and the signer's current authority again. `pnpm security:ledger --apply-dispositions <plan.json>` applies a shadow review plan, in which each shadow-flagged entry is retired, given governance fields, or accepted with a reason. A tenant charter naming the new decision type `security_ledger_disposition` decides and applies the plan at once. Without such a charter, one approval request is filed for the plan, and re-running with `--approval-id` applies it once a person approves it. Stopping or cancelling the real service still goes through a human approval.
