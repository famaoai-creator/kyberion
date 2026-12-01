---
category: Fixed
---

- Stabilized the `stops a Pipeline wait/command after a separate process adds a dependency` test in `dot_executor_step.test.ts`, which flaked on CI at its 15 s cap: the test deliberately exercises cross-process mutation, so its child `node --import ts-loader` spawns are the subject rather than a mockable edge. Raised the per-child `timeoutMs` (5 s → 30 s), the command pid wait (4 s → 20 s), and the test budget (15 s → 60 s, matching the same-suite `dot_lifecycle_worker` convention) so loaded CI runners have headroom.
