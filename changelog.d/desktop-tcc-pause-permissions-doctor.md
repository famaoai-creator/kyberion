---
category: Added
---

- **Desktop permission gates are pauses, and `permissions doctor`** — a macOS Accessibility / Screen Recording / Automation denial in `system-actuator` `computer_interaction` now returns `awaiting_human_actuation` (`pause_kind: tcc_*`, `resume_check: macos_permission:<kind>=granted`) instead of a failure; `computer_assist` passes the pause through. `pnpm kyberion permissions doctor [--json]` reports desktop-control and capture permissions as a shared readiness report and exits 1 when a required grant is denied. `type_into_focused_input` accepts a `sealed_handle` (opened only inside the typing sink, scoped to the focused application).
