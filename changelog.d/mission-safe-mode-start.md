---
category: Changed
---

- **Missing identity no longer stops public-tier work** — `pnpm mission start` on a public-tier mission now proceeds in safe mode (reads and reversible changes; `pnpm kyberion now` reports `not_onboarded`) with a diagnostic warning instead of refusing with "Sovereign profile incomplete". Personal and confidential tiers still require onboarding, and a missing install still fails. `AGENTS.md`: `needs_onboarding` → onboard when a human is present, otherwise continue public-tier work in safe mode and report it.
- **`pnpm kyberion goal --summary "<goal>"`** records a mission's first agreed goal without an approval round (a first record is not a change, as with `start --goal`); an agreed goal is still changed only through `pnpm mission scope-approve`.
