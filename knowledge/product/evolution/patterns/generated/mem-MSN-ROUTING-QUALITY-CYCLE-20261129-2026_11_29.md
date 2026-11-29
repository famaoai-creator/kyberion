---
record_id: mem-MSN-ROUTING-QUALITY-CYCLE-20261129-2026_11_29
kind: pattern
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-ROUTING-QUALITY-CYCLE-20261129-2026_11_29
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-29T04:32:21.379Z
source_branch: feat/learned-task-model-routing
source_commit: cd47636b7c42667f003027c39f0b45c30c0e94dd
---

# Check the model at every runtime reuse boundary

Delegation and runtime caches must apply the same model constraints as a cold start.

## Applicability

- mission
- mission:MSN-ROUTING-QUALITY-CYCLE-20261129

## Reusable Steps

1. Delegation and runtime caches must apply the same model constraints as a cold start

## Expected Outcome

Resolve the enforced model and available providers before returning an existing handle. Compare aliases through the model registry and preserve capability and provider constraints. Cover a pending start, a busy handle, an idle replacement and the cached delegation entry point. In operator reports expose the model actually reported by the provider, the observation count, and the most specific scope to which quality evidence can be attributed.

## Evidence

- active/missions/public/MSN-ROUTING-QUALITY-CYCLE-20261129/evidence/implementation-report.md
- active/missions/public/MSN-ROUTING-QUALITY-CYCLE-20261129/evidence/test-report.md
- active/missions/public/MSN-ROUTING-QUALITY-CYCLE-20261129/evidence/REVIEW-execution-implement.md

## Artifacts
