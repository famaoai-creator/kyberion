---
category: Changed
---

- **Main-CI triage now closes its own issues when the workflow goes green** — `main-failure-triage.yml` gained a `close-resolved` job: when `CI` or `Cross-OS Smoke` completes successfully on `main`, every open `ci-main-red` issue that workflow opened (matched by the workflow name in the issue body) is commented and closed. Signatures are failure-derived, so green means resolved; a recurrence opens a fresh issue under the same signature. A fix PR with `Fixes #<issue>` still closes early on merge.
- **Sharper `unknown` triage evidence** — `scripts/lib/ci/ci-failure-triage.ts` now anchors unclassified failures on the `##[error]` step-end annotation and attaches the preceding step tail (the real error text) instead of the first generic "error"-looking line — echoed script lines like `echo "::warning::…failed"` no longer become the evidence. The generic scan remains as fallback for logs without annotations.
