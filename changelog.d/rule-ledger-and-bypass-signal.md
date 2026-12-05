---
category: Added
---

- **Rule ledger and advisory budget** — `knowledge/product/governance/rule-ledger.json` records what enforces each AGENTS.md §1/§2 rule. The new `rule-ledger` gate (`pnpm check`, pr scope) fails when a rule has no entry, an entry is stale, or a ref does not resolve, and when advisory-only rules exceed `budget.max_advisory` (10). It prints the share of rules enforced in part and in full, and lists advisory rules past the review horizon as retirement candidates. Workflow: `knowledge/product/governance/rule-ledger.md`.
- **Governed-path bypass signal** — `shell-command-policy.json` gains `governed_paths` (`gh pr create` → `pnpm kyberion pr create`, `gh pr merge` → `pnpm kyberion pr merge`). A match never changes the verdict. The new `governed-path-bypass` learning-signal source clusters such commands from the audit chain into hints for the owner of the governed path.
