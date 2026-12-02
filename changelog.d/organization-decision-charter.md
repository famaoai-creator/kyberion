---
category: Added
---

- **Organization prioritization and review decisions can be decided under a charter** — `pnpm organization decision transition ... --record-status approved --chosen-option <o> --rationale <why> --tenant-slug <t> --under-charter --apply` approves a `prioritization` or `review` decision when the tenant's accountability charter names `organization_prioritization` / `organization_review`; the decision records `charter:<id>` and the charter carries the write authority for that one transition. Approval, policy, SLO and automation-boundary decisions keep the strongly authenticated human flow.
