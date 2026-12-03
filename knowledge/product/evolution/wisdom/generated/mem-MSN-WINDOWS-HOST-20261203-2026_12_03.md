---
record_id: mem-MSN-WINDOWS-HOST-20261203-2026_12_03
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-WINDOWS-HOST-20261203-2026_12_03
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-12-03T13:22:20.100Z
source_branch: codex/windows-host-readiness-20261203
source_commit: fbea46376ee19e365aa6c95887e05627e014618c
---

# Bind Windows screenshot evidence to one window

Verify the process and window identity around rendering and keep window failures explicit.

## Hint Scope

mission

## Trigger Phrases

- Bind Windows screenshot evidence to one window

## Content

For verification in a Windows desktop workflow, enumerate windows for the exact target process. Require a unique visible window, pass the selector to the existing screenshot actuator and verify the redacted artifact. Treat missing or ambiguous targets as run evidence. Refine the selector and verify the workflow again before promoting a reusable revision.

## Recommended References

- active/missions/public/MSN-WINDOWS-HOST-20261203/evidence/distillation.md

## Evidence

- active/missions/public/MSN-WINDOWS-HOST-20261203/evidence/distillation.md

## Artifacts
