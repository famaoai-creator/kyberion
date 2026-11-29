---
category: Added
---

- **Volatile working-memory read-back + auto handoff** — mission `kickoff`/`resume` now prints the mission's NOW face (Current Focus / Next Action / Context) and MEMORY bullets via `printVolatileWorkingMemory`, so the volatile faces are no longer write-only; the goal-driven turn prompt caps injected tool history at 16 entries with a deterministic elision notice and a 4000-char per-entry cap instead of silently slicing; and when the session-length nudge fires it auto-writes a `runtime/session-length/<key>-handoff.md` continuation brief (counters, focused mission, NOW face, MEMORY bullets, resume pointer) instead of only suggesting one. [MSN-CTX-MANAGEMENT-20261129]
