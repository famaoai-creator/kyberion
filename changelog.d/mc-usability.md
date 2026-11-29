---
category: Fixed
---

- mission_controller: unknown `--flags` no longer leak into positional args (previously `--task <x>` reported a misleading `task '--task' not found`) — they now fail fast with a did-you-mean suggestion; the flag vocabulary (`BOOLEAN_FLAGS`/`VALUE_FLAGS`) was completed with 54 missing flags (dispatch/approval/review options) and a drift-guard test keeps it in sync; a bare `--` ends option parsing
- mission_controller: `task not found` errors now name the looked-up task id
- mission finish: the workflow-reuse assessment runs on its own `workflow-reuse` purpose mapped to the `standard` LLM profile instead of sharing `distill`→`heavy` — finish no longer blocks ~2min on the heavy model for a best-effort draft (`distill` stays heavy for knowledge quality)
