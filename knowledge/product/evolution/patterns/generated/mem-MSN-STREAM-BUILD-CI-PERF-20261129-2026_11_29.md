---
record_id: mem-MSN-STREAM-BUILD-CI-PERF-20261129-2026_11_29
kind: pattern
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-STREAM-BUILD-CI-PERF-20261129-2026_11_29
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-29T08:43:51.436Z
source_branch: perf/stream-build-ci
source_commit: 09d2df00540d0e550bdb2a65eb161c0b0cf5995a
---

# Associate SSE file revisions with the scan cursor

Bind a guarded pre-read file revision to a viewer-local SSE cursor and verify both idle work and append delivery.

## Applicability

- mission
- mission:MSN-STREAM-BUILD-CI-PERF-20261129

## Reusable Steps

1. Bind a guarded pre-read file revision to a viewer-local SSE cursor and verify both idle work and append delivery

## Expected Outcome

Capture guarded file identity and revision before reading and retain that revision only with the returned scan cursor. A write during the read then invalidates the cached revision on the next poll. Keep cache entries local to each viewer and retain the existing reader for uncertain metadata. Test append-during-read, incomplete lines, reconnect, tenant isolation and EOF on abort. Measure idle polls and append delivery separately for multiple connections.

## Evidence

- active/missions/public/MSN-STREAM-BUILD-CI-PERF-20261129/evidence/test-report.md
- active/missions/public/MSN-STREAM-BUILD-CI-PERF-20261129/evidence/implementation-report.md

## Artifacts
