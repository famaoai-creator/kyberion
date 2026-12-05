---
category: Fixed
---

- `check chronos-perf` now warms each operations-console page, evaluates median FPS across repeated samples, records the raw run statistics needed to separate measurement noise from real regressions, and stops its owned local server process group instead of leaving the measurement command hanging.
