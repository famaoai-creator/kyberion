---
record_id: mem-MSN-LEARNED-MODEL-ROUTING-20261129-2026_11_28
kind: pattern
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-LEARNED-MODEL-ROUTING-20261129-2026_11_28
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-29T04:31:52.493Z
source_branch: feat/learned-task-model-routing
source_commit: cd47636b7c42667f003027c39f0b45c30c0e94dd
---

# Attribute model outcomes to the provider response for each attempt

A scoped model and role comparison depends on the identity returned for the specific attempt.

## Applicability

- mission
- mission:MSN-LEARNED-MODEL-ROUTING-20261129

## Reusable Steps

1. A scoped model and role comparison depends on the identity returned for the specific attempt

## Expected Outcome

Carry an immutable attempt ID from delegation to completion. Clear the previous response model on retry, then record a model outcome only when the provider reports the identity of that response. Count each mission, work item, role and model outcome once across dispatch and retrospective replay. Compare eligible peers within the authorized partition and retain explicit selections and capability limits.

## Evidence

- active/missions/public/MSN-LEARNED-MODEL-ROUTING-20261129/evidence/implementation-report.md
- active/missions/public/MSN-LEARNED-MODEL-ROUTING-20261129/evidence/test-report.md
- active/missions/public/MSN-LEARNED-MODEL-ROUTING-20261129/evidence/REVIEW-execution-implement.md

## Artifacts
