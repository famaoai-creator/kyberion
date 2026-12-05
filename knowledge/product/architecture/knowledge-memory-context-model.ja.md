---
title: メモリとナレッジのコンテキスト・アダプタモデル
tags: [memory, knowledge, context, adapter, promotion, tiering]
last_updated: 2026-12-05
---

# メモリとナレッジのコンテキスト・アダプタモデル

メモリとナレッジは同じデータとして扱わない。メモリは作業中の揮発的な状態、ナレッジは承認と provenance を持つ長期参照資産である。

```text
capture → normalize → scope/tier 判定 → store → recall
→ promotion proposal → approval → publish → verify → archive/forget
```

`KnowledgeContext` は保存先を持たず、目的、tier、tenant、provenance、retention、`training_use` を表す。保存先や同期先は `KnowledgeAdapter` の capability として登録する。actuator や workflow は adapter 名で分岐せず、`capture`、`recall`、`proposePromotion`、`publish`、`archive`、`forget` の capability を呼び出す。

既存の `working-memory-actuator` は揮発メモリ、`memory-promotion-queue` は昇格候補、`KnowledgeProvider` は scoped read、Cowork bridge は外部同期を担当する。これらを一度に置き換えず、共通 context と adapter seam に段階的に接続する。

personal / confidential から public への昇格には、provenance、redaction、承認を要求する。`training_use` の既定値は `local_only` とし、外部送信を許す場合だけ明示的に上げる。

昇格した記録は、保存されるだけでなく recall で取り出せる必要がある。記録は公開時に、記録自身の内容から導いた検索用 frontmatter（`title`、`tags`、`last_updated`、候補が宣言した場合だけ `role_affinity` / `runtime_stages`）を持つ。到達度（`promoted → reachable → retrieved → opened → used`）の測り方は [Corporate Memory Loop §7.9](./corporate-memory-loop.md#79-measure-reach-not-just-storage) を参照する。

recall が作業に届く経路は 2 つある。ミッションは context pack で昇格記録を受け取る。直接のホストセッション（Claude Code、Devin、Codex）は、プロンプト送信時に受け取る。UserPromptSubmit フックが、タイトルかタグがプロンプトと一致する product/public の記録を最大 3 件、参考情報として追加する。配信ごとに受領記録（`recipient_kind: host_session`）を残し、プロンプト自体は保存しない。判定ルール、時間予算、受領記録の詳細は [Corporate Memory Loop §7.9](./corporate-memory-loop.md#79-measure-reach-not-just-storage) を参照する。
