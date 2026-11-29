---
category: Fixed
---

- The actuator playground no longer swallows state silently: a corrupt `sessions/<name>.json` is reported as unreadable by `--show` and marked `UNREADABLE` in `--sessions` (instead of "no recorded steps" / being hidden); `--record` combined with `--check`/`--dry-run` returns a `record_skipped` note instead of dropping the flag; and a `--quiet` live run still prints the result as one compact JSON line via the new `ScriptContext.printResult` channel (`--quiet` silences narration, not the answer a run exists to produce — other `defineScript` CLIs can adopt the channel the same way).
