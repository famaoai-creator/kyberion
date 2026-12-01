---
category: Fixed
---

- **Playground test hermeticity** — three session-recording tests no longer depend on a locally built `dist/libs/actuators`; they inject `resolveExecutable` like the rest of the suite, so they pass on a fresh checkout without triggering a real `build:actuators` run.
