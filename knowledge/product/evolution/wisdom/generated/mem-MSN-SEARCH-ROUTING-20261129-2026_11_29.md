---
record_id: mem-MSN-SEARCH-ROUTING-20261129-2026_11_29
kind: knowledge_hint
tier: public
knowledge_domain: product
owner_nhi: ''
candidate_id: mem-MSN-SEARCH-ROUTING-20261129-2026_11_29
supersedes: ''
superseded_by: ''
project_id: ''
task_session_id: ''
specialist_id: ''
locale: ''
created_at: 2026-11-29T07:17:47.418Z
source_branch: feat/agent-usability-20261129
source_commit: 872060127cbacdf38f974f4a0969a3749a591aca
---

# Cross-surface discovery search returns runnable commands

Extend --search across ops, commands, and pipelines with run strings so I want to X resolves to an executable next step on the right surface.

## Hint Scope

mission

## Trigger Phrases

- When a discovery query spans multiple surfaces, return one result with a section per surface (actuators, commands, pipelines), each entry carrying a runnable run string or an honest hint (templates point at the README, not a dead path). Keep section keys always present so empty means searched-nothing vs not-searched. Resolve i18n description keys at search time rather than indexing key strings.

## Recommended References

- active/missions/public/MSN-SEARCH-ROUTING-20261129/evidence/distillation.md
- active/missions/public/MSN-SEARCH-ROUTING-20261129/evidence/implementation-report.md

## Evidence

- active/missions/public/MSN-SEARCH-ROUTING-20261129/evidence/distillation.md
- active/missions/public/MSN-SEARCH-ROUTING-20261129/evidence/implementation-report.md

## Artifacts
