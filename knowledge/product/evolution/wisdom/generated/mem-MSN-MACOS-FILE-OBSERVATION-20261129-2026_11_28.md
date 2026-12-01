---
record_id: mem-MSN-MACOS-FILE-OBSERVATION-20261129-2026_11_28
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-MACOS-FILE-OBSERVATION-20261129-2026_11_28
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-28T20:39:44.322Z
source_branch: feat/macos-file-observation-20261129
source_commit: 95637def794717e4ebca3b621a06dd0b7588ef13
---

# Require exact accessibility evidence for macOS document observation

Report an exact document-path match only when the default app exposes it through AXDocument. Treat incomplete accessibility coverage as unavailable.

## Hint Scope

mission

## Trigger Phrases

- Admit a repository-scoped regular file through the actuator's path checks before querying macOS. Query the default handler's window metadata and return only the observation status, handler identifier, and availability reason. An observed result records that a window exposed the exact document path during the scan. A complete scan with usable metadata and no match covers only the default handler's observed windows. Incomplete metadata or enumeration yields unavailable. In the live macOS smoke check, the CLI identified TextEdit and returned unavailable because it obtained no document evidence. The live exact-match case remains unverified.

## Recommended References

- active/missions/public/MSN-MACOS-FILE-OBSERVATION-20261129/evidence/implementation-report.md
- active/missions/public/MSN-MACOS-FILE-OBSERVATION-20261129/evidence/test-report.md

## Evidence

- active/missions/public/MSN-MACOS-FILE-OBSERVATION-20261129/evidence/implementation-report.md
- active/missions/public/MSN-MACOS-FILE-OBSERVATION-20261129/evidence/test-report.md

## Artifacts
