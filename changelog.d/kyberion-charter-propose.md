---
category: Added
---

- **`pnpm kyberion charter propose` / `charter show`** — the agent drafts the charter it needs and the accountable human signs it once. Without options the draft is the narrowest charter (personal scope, no money, no external effects, 30 days); each option (`--per-day`, `--allow-spend`, `--decision`, `--operation '<grant json>'`, `--tenant`, `--days`) widens it and appears in the exact statement the human will sign, which the command prints. A draft grants nothing: acceptance stays with the authenticated human on a signed-in surface. Charter proposals now also cover the personal scope (stored in the personal tier) and record `proposed_by_kind: agent`. `kyberion now` shows "waiting for the human's signature" instead of "draft a charter" while a draft is pending.
