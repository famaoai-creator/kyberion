---
category: Fixed
---

- The actuator playground now fails fast on silently-inert flag combinations instead of dropping them: inspection verbs (`--sessions`, `--show`, `--list`, `--describe`, `--search`) combined with session-write/execution flags (`--record`, `--reset`, `--drop-last`, `--actuator`, `--op`, `--params`) error naming the inert flag; `--emit-adf` combined with `--check`/`--dry-run` refuses rather than writing the ADF anyway; and bare `--search` names `--list` as its companion instead of the misleading "requires --actuator and --op" message.
