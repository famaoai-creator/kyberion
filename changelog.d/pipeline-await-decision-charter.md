---
category: Added
---

- **Pipeline decision steps can be delegated to a charter — only when the author says so** — `core:await_decision` still asks a human by default. A pipeline author may add `charter_delegable: { "decision_type": "<type>" }` to a decision step; then, if the scope's active accountability charter names that decision type, the charter decides the step (recorded in the charter ledger, halted by a stop) and the run continues without suspending. Steps that authorize another step's execution (`approval_for`) never take this path. The schema `pipeline-adf.schema.json` validates the new parameter.
