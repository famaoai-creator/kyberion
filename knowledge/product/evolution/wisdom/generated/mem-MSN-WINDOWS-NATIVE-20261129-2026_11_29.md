---
record_id: mem-MSN-WINDOWS-NATIVE-20261129-2026_11_29
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-WINDOWS-NATIVE-20261129-2026_11_29
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-29T08:15:57.450Z
source_branch: codex/windows-native-operations-20261129
source_commit: 4b792e2a9dcf59f26f6d7b4257a6f7052ab5811f
---

# Verify Windows desktop capabilities per operation

Probe prerequisites independently and preserve foreground scope when a window cannot be captured.

## Hint Scope

mission

## Trigger Phrases

- ## Applicability

Windows desktop operations using the OS driver.

## Procedure

Probe the interactive screen and the native speech and WAV facilities independently. Keep screenshot destination writes in secure I/O. For foreground-window capture, resolve the Win32 handle and report an unavailable foreground when the interactive session cannot supply it. Verify app inventory, screenshot bytes and speech independently. Use an interactive desktop and a real audio endpoint when validating rendering or playback.

## Recommended References

- active/missions/public/MSN-WINDOWS-NATIVE-20261129/evidence/distillation.md

## Evidence

- active/missions/public/MSN-WINDOWS-NATIVE-20261129/evidence/distillation.md

## Artifacts
