---
category: Security
---

- **Missing or corrupt security policy no longer silently permits writes** — when `security-policy.json` is missing, writes fail closed except for unpartitioned bootstrap scratch under `active/shared/tmp/`; when the file exists but cannot be parsed, every mutating write fails closed until a person repairs it. Public reads remain available in the missing-policy bootstrap state, while protected personal and confidential paths remain denied in both states.
