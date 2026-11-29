---
category: Fixed
---

- actuator playground: reject unknown flags before dispatch with a did-you-mean hint — a typo'd `--check` previously degraded a do-not-execute intent into a live run
- actuator playground: route `--delegated-trust` (a `pnpm pipeline` flag) to a named error instead of silently ignoring it
- actuator playground: reject emit-only flags (`--name`/`--out`/`--request-trust`/`--allow-unattended`) under execution runs
- actuator playground: refuse the interactive wizard on non-TTY stdin with a named fix instead of stalling on an unreadable menu
