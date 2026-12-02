---
category: Added
---

- **Shared policy-decision audit envelope** — denial and warning audit records across governed policy-enforcement sites (secure-io file/command gates, egress policy, shell-command hook denials, operation-policy gate, and subagent-capability enforcement) now embed one validated envelope (`metadata.policy_decision`) with a normalized verdict vocabulary (`allow`/`deny`/`require_approval`/`defer`/`inform`) alongside each evaluator's raw verdict. Operators and doctor telemetry can query cross-policy decisions uniformly; unmapped verdict literals degrade to `defer` with a bounded warn-once diagnostic instead of being guessed.
