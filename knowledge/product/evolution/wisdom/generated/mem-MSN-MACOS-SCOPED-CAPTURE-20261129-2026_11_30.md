---
record_id: mem-MSN-MACOS-SCOPED-CAPTURE-20261129-2026_11_30
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-MACOS-SCOPED-CAPTURE-20261129-2026_11_30
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-30T00:39:53.144Z
source_branch: fix/scoped-macos-window-capture-20261129
source_commit: 96636a8e33260c956e6fac7dae457ecbbe3db4c2
---

# Keep named macOS screenshots scoped to one window

Resolve one on-screen window for a named target and fail when macOS cannot resolve or capture it. Keep window discovery separate from image capture.

## Hint Scope

mission

## Trigger Phrases

- Require one application process and one matching on-screen window for a named screenshot. Use the native window ID and the existing screenshot redaction path. If the target is unavailable or ambiguous, or macOS refuses capture, return the failure and remove the raw staging file. Never fall back to another window or to the whole display. Accessibility window discovery can include off-screen windows, so listing a title does not establish that the window can be captured. Accessibility and Screen Recording are separate permissions. A live exact-title Finder capture produced a redacted PNG. Separate live checks returned no image for a missing app and for a window that macOS refused to capture. The live discovery check returned no Finder titles in that session.

## Recommended References

- active/missions/public/MSN-MACOS-SCOPED-CAPTURE-20261129/evidence/implementation-report.md
- active/missions/public/MSN-MACOS-SCOPED-CAPTURE-20261129/evidence/test-report.md
- active/missions/public/MSN-MACOS-SCOPED-CAPTURE-20261129/evidence/REVIEW-execution-implement.md

## Evidence

- active/missions/public/MSN-MACOS-SCOPED-CAPTURE-20261129/evidence/implementation-report.md
- active/missions/public/MSN-MACOS-SCOPED-CAPTURE-20261129/evidence/test-report.md
- active/missions/public/MSN-MACOS-SCOPED-CAPTURE-20261129/evidence/REVIEW-execution-implement.md

## Artifacts
