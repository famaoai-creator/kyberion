---
category: Fixed
---

- **CI `registration-tests` gate no longer times out on main** — it ran 22 test files that the core and actuators suites already run on every PR, and took 190–299s of its 300s budget (three timeouts on main, 2026-12-02/03). Those files now run only in their suites; the gate keeps the registration and boundary ratchets (28 files, about half the load time). The duplicate baseline is now empty and may only stay that way or grow with a stated reason.
