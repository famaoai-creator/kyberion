---
record_id: mem-MSN-MAC-NATIVE-INGEST-20261129-2026_11_28
kind: pattern
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-MAC-NATIVE-INGEST-20261129-2026_11_28
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-28T20:10:00.723Z
source_branch: feat/mac-native-ingest-20261129
source_commit: 7cb77d1341d22001780c2b6d8cb8f147487e98c9
---

# Verify macOS file handoff with an independent observation

A successful Launch Services handoff confirms command delivery. Verify the resulting application or Finder selection separately.

## Applicability

- mission
- mission:MSN-MAC-NATIVE-INGEST-20261129

## Reusable Steps

1. A successful Launch Services handoff confirms command delivery
2. Verify the resulting application or Finder selection separately

## Expected Outcome

Use the governed system actuator for local file handoff. macOS open_path asks Launch Services to open the item, and reveal_path asks Finder to select it. A delivered_unverified receipt records the handoff and leaves the resulting UI state unverified. If verification is required, check ax_runtime_status before dispatch and capture a targeted observation afterward. If the accessibility runtime is unavailable, report the handoff and the observation failure separately. A missing observation alone is insufficient reason to retry a handoff whose result marks retry unsafe.

## Evidence

- active/missions/public/MSN-MAC-NATIVE-INGEST-20261129/evidence/test-report.md
- active/missions/public/MSN-MAC-NATIVE-INGEST-20261129/evidence/implementation-report.md

## Artifacts
