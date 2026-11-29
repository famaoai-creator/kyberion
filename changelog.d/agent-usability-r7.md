---
category: Fixed
---

- actuator playground: reject stray positional args instead of silently dropping them (`flags take --key <value> form`)
- actuator playground: reject empty flag values naming the flag — `--actuator ''` previously errored "Unknown --actuator 'true'"
- actuator playground: support GNU `--flag=value` syntax (previously rejected as an unknown flag)
- actuator playground: reject a flag given twice with different values instead of last-winning silently
