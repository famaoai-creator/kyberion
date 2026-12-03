---
category: Fixed
---

- Browser-control, sealed-material and secret side-channel test state now lives in the per-pool Vitest sandbox, so concurrent suites no longer delete each other's sessions, jobs and cards or write into the operator's live tree.
- The storage-retention catalog now covers `sealed-material` (never age-deleted, because it holds the seal key) and `secret-side-channel` (one-day TTL).
