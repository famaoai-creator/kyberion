---
record_id: mem-MSN-MAC-ARTIFACT-REVEAL-20261129-2026_11_30
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-MAC-ARTIFACT-REVEAL-20261129-2026_11_30
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-30T00:37:31.989Z
source_branch: feat/mac-artifact-reveal-20261129
source_commit: 375fb8e4dc2f0a3efc43917b5cfc7680f25c283c
---

# Validate artifact scope before a native file handoff

Resolve published artifact IDs within the active scope and admit the local path before calling the native file manager.

## Hint Scope

mission

## Trigger Phrases

- Apply the same exact scope comparison to artifact feedback and artifact-ID handoff. Use a repository-local regular file for a published ID and reject symbolic links or paths outside the repository. Finder reveal needs authorized path metadata. Opening the file also requires a content-read admission. Exercise Unicode paths and rejected scope or link cases through the built macOS CLI. In the live check, the CLI dispatched the Unicode path and in-scope ID, while rejecting a symlink and the ID without the project scope. An independent query showed the related Finder folder title. The selected item and the opened document were not independently observed.

## Recommended References

- active/missions/public/MSN-MAC-ARTIFACT-REVEAL-20261129/evidence/implementation-report.md
- active/missions/public/MSN-MAC-ARTIFACT-REVEAL-20261129/evidence/test-report.md

## Evidence

- active/missions/public/MSN-MAC-ARTIFACT-REVEAL-20261129/evidence/implementation-report.md
- active/missions/public/MSN-MAC-ARTIFACT-REVEAL-20261129/evidence/test-report.md

## Artifacts
