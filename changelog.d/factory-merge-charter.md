---
category: Changed
---

- **Code factory medium-risk merges no longer proceed on silence by default** — a medium-risk factory PR used to merge once a 120-minute veto window passed without objection. Now it merges only when the tenant's signed accountability charter names the new `factory_merge` decision type: the signer answers for it, and the decision is bound to the repository and head commit and recorded in the charter ledger. Without such a charter a human decides. An operator objection still wins over a charter. The veto window stays available only when the active autonomy profile explicitly opts into it (`notify_veto_window_minutes`, e.g. `KYBERION_AUTONOMY_PROFILE=hotl_default`). Low-risk and high-risk handling is unchanged.
