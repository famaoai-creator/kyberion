---
category: Fixed
---

- actuator playground: `--reset`/`--drop-last` refuse to run under `--check`/`--dry-run` — a do-not-execute flag previously rode through a destructive session write (verified: `--reset` wiped a session while claiming "--check runs are not recorded")
- actuator playground: `--check` + `--dry-run` rejected as contradictory preview modes instead of silently picking check
