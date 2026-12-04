---
record_id: mem-MSN-GOV-FOLLOWUPS-20261204-2026_12_04
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-GOV-FOLLOWUPS-20261204-2026_12_04
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-12-04T02:29:23.789Z
source_branch: fix/governance-followups-20261204
source_commit: 7d1afbdf32bf62dd279f38909180c90cb7302242
---

# Governance checks need authenticated identity, durable anchors and injected verifiers

Separation-of-duties and tamper-evidence checks added to agent-writable stores only hold when identity, anchoring and role reach are each checked at the right boundary.

## Hint Scope

mission

## Trigger Phrases

- Governance checks need authenticated identity, durable anchors and injected verifiers

## Content

- Agent identity from environment markers is a hint, not authentication: compare every principal the process carries, record the proposer on every path that builds a candidate (mission distill builds its own candidate literal, not through createMemoryPromotionCandidate), and accept a human bypass only from an authenticated approval record bound to the exact content.
- A store an agent role can write is tamper-evident only when each event is anchored durably elsewhere (auditChain.recordDurable) under a store lock; refuse unanchored or legacy records instead of trusting them, and tell the owner why a record was refused.
- A verifier that assumes a broader role must be injected at the public entry point; calling it from a shared core function makes the role reachable from every background worker (role-assumption-reachability gate).
- Re-tagging denial messages changes recorded equivalence-fixture labels: relabel mechanically and prove with a label-normalised diff that no allow/deny verdict changed.

## Recommended References

- active/missions/public/MSN-GOV-FOLLOWUPS-20261204/evidence/distillation.md

## Evidence

- active/missions/public/MSN-GOV-FOLLOWUPS-20261204/evidence/distillation.md

## Artifacts
