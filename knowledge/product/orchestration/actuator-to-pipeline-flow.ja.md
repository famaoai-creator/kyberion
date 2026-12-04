---
title: Actuatorからパイプライン登録までの流れ（利用→提携→登録）
category: Orchestration
tags: [actuator, playground, collaboration, adf, pipeline-promote, procedure, trust]
importance: 8
author: Kyberion
last_updated: 2026-12-04
role_affinity: [ecosystem_architect, mission_controller, operator, researcher]
phase_affinity: [alignment, execution, review]
---

# Actuatorからパイプライン登録までの流れ

正本は [actuator-to-pipeline-flow.md](./actuator-to-pipeline-flow.md)（英語）。
本書は運用用の日本語 aid です。乖離があれば英語が優先されます。

アクチュエータの試し打ちから再利用可能な登録までの最短経路は
**利用 → 提携 → 登録** の一本です。2026-10-03 に実機検証済み。

## 1. 調べる（何が動くか）

カタログは2層で粒度が違います。

- `manifest.json`（`libs/actuators/*/manifest.json`）— 粗い入口。
  pipeline 駆動型（file / browser / media / network / code）は `pipeline` のみ。
- `knowledge/product/orchestration/actuator-op-discovery.json` — `describeOps()`
  生成の細粒度 step op（`pnpm generate:op-registry` で再生成）。人向けは
  `CAPABILITIES_GUIDE.md`。

```bash
pnpm capabilities            # manifest走査（build不要）。+N step ops のヒント付き
pnpm generate:op-registry    # op変更後の再生成
```

## 2. 試す（playground）

```bash
pnpm playground --actuator <id> --op <op> --params '{...}' --check    # 検証のみ
pnpm playground --actuator <id> --op <op> --params '{...}' --dry-run  # 検証のみ（素のcapture系opは実行）
pnpm playground --actuator <id> --op <op> --params '{...}'           # 本実行
```

注意点:

- `--op` は manifest の op と discovery の step op の両方を受け付けます。
- `pipeline` を受け付ける actuator の discovery 専用 op は一段パイプライン
  （`{action:"pipeline", steps:[{type, op, params}]}`）に包んで実行します。
  本番 ADF と同じ形です。素の単体 action は「pure pipeline-driven」で拒否されます。
  `pipeline` を持たない actuator（agent/secret 等）は単体 action のままです。
- 包んだパイプラインの `--check` / `--dry-run` は検証のみ。
  本実行にはフラグを付けません。
- `secret-actuator set` の値付き live 実行は禁止。
  `pnpm kyberion secret introduce` / Concierge を使います。
- 知覚の本番経路は sense 動詞です（`perception-playbook.md`、
  `action-playbook.md`）: `pnpm kyberion read|see|listen|watch`。

複数ステップを記録して ADF draft 化（scratch → ADF）:

```bash
# 先に tenant を bind — scratch 配置は active scope に従う
pnpm scope use --tier confidential --tenant <slug>
pnpm playground -- --actuator <id> --op <op> --params '{...}' --record <name>  # 成功した live 実行ごとに追記
pnpm playground -- --record <name> --drop-last ...                            # 直前ステップを取り消し（単独なら削除のみ）
pnpm playground -- --sessions / --show <name>                               # 記録済みセッションの確認
pnpm playground -- --emit-adf <name> --request-trust                        # draft 出力＋trust 承認リクエスト発行
pnpm kyberion approvals --approve <request-id>                              # 人間が承認（TTY）
# ここで `pnpm kyberion approve … project-trust` は使わない — tenant reasoning を
# 起動して CREDENTIAL_BINDING_REQUIRED で止まりやすい
pnpm pipeline --input active/shared/tmp/confidential/<slug>/actuator-playground/<name>.adf.json \
  --project-trust-approval <request-id>
# public draft:
pnpm pipeline:promote --input <adf>.json --run <run-id> --source-is-public
# tenant draft（confidential/personal）— asset ledger 用に identity が必要:
MISSION_ROLE=worker KYBERION_BASE_ROLE=worker \
  pnpm pipeline:promote --input <adf>.json --run <run-id> --tenant <slug>
```

セッションと draft は active scope の scratch パーティション
（`active/shared/tmp/<tier>/<tenant|shared>/actuator-playground/`）に置かれます。
tenant 試行（稟議ブラウザ探索など）は legacy の非分割 scratch に混ざらず、
その tenant の床に残ります。保護 tier の record / emit / sessions（および子 actuator）は
tenant-bound の `actuator_playground_worker` ロールで動きます（media scratch の
`perception_media_worker` と同じ型）。scratch の draft は project-local コンテンツなので、
実行には人間の project-trust 承認が必要で、昇格には同じファイルの成功した
エンジン実行の `--run <run-id>` が必要です。`--emit-adf` はこの run カード
（次の一手順）を表示します。`{{placeholder}}` がある draft では
`--context '{...}'` ヒントも出ます。

### tenant 試行の運用メモ

- **scratch と同じ checkout で通す。** セッション / ADF / run journal
  （`active/shared/runtime/pipeline-library-runs/…`）/ `pipeline:promote` は
  同じリポジトリ root を共有する必要があります。record していない worktree や
  main から promote すると `source ADF must be an existing regular file` になります。
  `--tenant` promote は journal を
  `…/pipeline-library-runs/confidential/<slug>/` から探します（別 checkout の
  `public/shared/` にはありません）。
- **personal tenant profile。** promote は _この_ checkout の
  `knowledge/personal/tenants/<slug>.json` を解決します（gitignore）。シンボリック
  リンクは拒否されるので、別 checkout にしか無い場合はコピーか再登録が必要です。
- **永続 tenant scope 下の actuator-only draft。** `vcs:*` / `file:*` などは
  モデル不要です。WorkItem の credential binding が無くても stub reasoning に
  degrade して進み、`CREDENTIAL_BINDING_REQUIRED` で止まらせません。reasoning /
  voice / secrets が必要なステップは従来どおり claimed WorkItem が必要です。
- **capture チャネル。** bare action payload（例: `vcs:log`）は
  `last_capture` / `last_transform`（または `params.export_as`）に載ります。
  one-step pipeline envelope は SDK 境界で畳まれ、`export_as` / `last_*`
  キーがあれば channel 値、なければ branded context patch になるので
  PTC / `system:json_query` も同じ channel 値を見ます（§5 Dispatch ABI
  参照）。記録時は具体的な params を好みます
  （例: `vcs:log` は `{"limit":5,"oneline":true}`）。
- **編集は trust を無効化。** ADF のバイトが変わったら、再度
  `--request-trust` / 承認が必要です。

charter 委任（人間承認の代替）: `envelope.delegated_decisions` に
`pipeline_trust_grant` を名付けた accountability charter は承認を肩代わり
できます。`--emit-adf` が有効な charter scope（person＋各 tenant）を探し、
該当があれば委任形を表示します:

```bash
pnpm pipeline --input <adf>.json --delegated-trust person          # person charter
pnpm pipeline --input <adf>.json --delegated-trust tenant:<slug>   # tenant charter
```

委任の判断はファイル内容に結合（correlation id が content hash を保持 →
編集すれば新しい判断）、charter ledger に記録されます。deny/`stop` は
通常の承認経路にフォールバックします。

## 3. 提携する（cowork / peer）

2系統を混同しないでください。

- **Cowork** = MCP facade + 知識同期（実行ブリッジなし）。
  `pipelines/cowork-integration-review.json` はヘルス確認のみ。
- **Peer** = 同一 tenant の runtime 間メッセージング。最短手順は
  `same-tenant-peer-quickstart.ja.md`（登録 → 同一 `tenant-id` → inspect →
  `peer:conversation`）、詳細は `peer-network.md`。

accept の断絶（仕様）:

- `pnpm kyberion peer collaboration accept` は**ローカル承認の記録のみ**。
  mission 状態を変更せず、WorkItem/A2A 提案も自動実行しません。
- accept 後も運用者が行います: 後続の追跡・実行 → 再利用するなら昇格（次節）。
  具体形: `pnpm work create-item --title "<件名>" --tenant-slug <tenant> --assignee-peer-id <peer> --tier confidential`。
  accept 時に CLI が `next_steps` を表示します。

## 4. 登録する（scratch → governed pipeline）

方針: まず成功まで持っていく（`active/shared/tmp/<job>/` か mission evidence
で scratch）。再利用見込みが出たら昇格します
（`pipeline-crystallization-memo.md`、`architecture/loop-closure-machinery.md`）。

繰り返し検知は機械的です: `pipelines/` 外の ADF 実行が成功するたび
`active/shared/runtime/feedback-loop/adhoc-pipeline-runs.json` に集計され
（`libs/core/pipeline/promotion-candidates.ts`）、同一 ADF が3回成功すると昇格候補として
実行出力と operator status packet に提示されます。パイプライン化されなかった
不確定な依頼は unhandled-intent registry に溜まり
（`pipelines/reconcile-unhandled-intents.json` が提案 stub を生成。スケジュールは
既定で無効・opt-in）。昇格後の最終段は accepted binding
（`libs/core/pipeline/accepted-pipeline-bindings.ts`）: 昇格済み pipeline + 成功 run journal

- 人間承認で `intent_id → pipelines/<slug>.json` を束ね、`run_intent` がその
  発話クラスの LLM compile をバイパスします（shape=pipeline・risk=low・confidence
  ≥0.9 が条件）。

昇格は2系統で入力が違います。

| 入力                                                         | コマンド                                                                                                                  | 出力                                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 成功済み **ADF 実行**一回分                                  | `pnpm pipeline:promote --input <adf>.json --run <run-id> [--name <slug>] [--trace <id>] [--dry-run] [--no-llm] [--force]` | `pipelines/<slug>.json` + `promotion` 由来記録 + README カタログ行 |
| Browser **recording**（`active/shared/runtime/recordings/`） | `promote-procedure` パイプライン                                                                                          | `ProcedureCatalog` 登録（Pattern A→B）                             |

ADF ライフサイクル: `draft → preflight → auto-repair → commit → execute`
（`validateAndRepairAdf`。permission/auth/config/env は fail-closed）。

配置:

- `pipelines/*.json` — システム self-ops のみ（pre-trust 実行可能）。
- `knowledge/product/pipeline-templates/*.json` — 正準ユーザーパターン
  （パラメータ化、preflight ゲート必須）。
- `knowledge/confidential/{tenant}/pipelines/*.json` — tenant 実装化。

Trust: `pipelines/` と templates 以外は `[TRUST_REQUIRED]` で失敗します。
`pnpm kyberion project-trust request <path>` → 人間が
`pnpm kyberion approvals --approve <id>` → `--project-trust-approval <id>`
付きで実行。編集で承認は無効化されます。
スケジュールは `schedule{id,cron,timezone,enabled}` ブロックと
`pnpm kyberion schedule register` が別途必要です。

### tenant のブラウザシナリオを 1 回の承認で流す（Run Manifest）

```bash
P=knowledge/confidential/<tenant>/scenarios/<name>.json
pnpm pipeline check $P                                  # 全ゲートを事前に確認（副作用なし）
pnpm pipeline fix $P [--write] [--move-profile]         # owner の端末で、機械的に直せる箇所を書き換える（既定は dry run）
pnpm kyberion project-trust request $P [--allow-unattended] [--runs-per-day N]
pnpm kyberion approvals --approve <request-id>          # tenant owner が端末で決裁
pnpm pipeline --input $P --project-trust-approval <request-id>
```

- 承認カードには、この run が行うこと（開くサイト、ページスクリプトごとの抜粋と SHA-256、どの secret をどのサイトのどのセレクタへ入力するか）が平文で出ます。承認すると、このファイルの束縛可能な外部ステップは、承認した owner 本人が普通の端末から実行したときに個別承認なしで動きます。エージェントのセッション（Claude Code、Codex、terminal-actuator の PTY など）や、別のメンバーの端末からの実行は attended になりません。実行開始時に `run manifest: N/M external steps pre-approved (charter …)` が 1 行出ます。
- `--allow-unattended` を付けたときだけ、ワーカー / Dot（端末に本人がいない実行）も同じ承認で動きます。既定は attended のみです。
- 1 日に束縛する run の数には上限があります（既定 20、`--runs-per-day N` で 1〜1000 を指定。カードに出て、決裁後は変えられません）。日の区切りは UTC です。上限に達した日のそれ以降の run は止まらず、外部ステップごとに承認を求めます。`pnpm pipeline check` の `trust` 行に `3/20 runs today` のように当日の数が出ます。
- 引き続きステップごとに承認を求めるもの: 実行時に決まるホストの URL、`script` の本文に `{{…}}` を含むか 2000 文字を超える evaluate、ref クリック、上限のないループ、`core:judge_route` より後のステップ、固定サイトを開く前やテンプレート化 / フレーム越え（`>>`、`internal:control=enter-frame`）のセレクタへ secret を入力するステップ、ブラウザ actuator 内部のボディ（`browser:while` など）、`core:include` / `core:run_pipeline`、`--resume` した run。secret は直前の遷移先のサイトでだけ入力できます。`pnpm pipeline check` の `effects` 行に理由付きで出ます。
- evaluate はスクリプトを固定し、実行時の値は `args` でデータとして渡します。例: `{"op":"browser:evaluate","params":{"script":"(a) => a.rows.length","args":{"rows":"{{rows}}"}}}`。`script` の中に `{{…}}` を書くと、そのステップは束縛できません（コード注入になるため）。
- `pnpm pipeline fix $P` は、機械的に直せる箇所を書き換えます: テンプレートを埋め込んだページスクリプト → `(a) => …` と `args`、run のパーティション外に書くステップのファイル → 閉じ込めたパス、`options.user_data_dir` → テナントのプロファイルのパーティション。差分と前後の網羅率を出します。`--write`（owner 本人の端末から）はテナントの artifact フロアにバックアップを取り、読んだ後にファイルが変わっていれば書きません。`--move-profile` は元のプロファイルも移します。安全に書き換えられないもの（資格情報、未知の形のスクリプト）は `manual` として出ます。書き換えたファイルは `project-trust request` からやり直します。
- ファイルを 1 バイトでも変えると manifest が変わるので、request からやり直します。

## 5. Dispatch ABI（入力と出力）

混同しやすい2つの seam:

- **入力（`actionInput`、#860）** — `defineCatalogBackedActuator` のオプション。
  handler が受け取る形を決める。既定は one-step pipeline envelope。
  `{ op, params }` / `{ action, params }` を取る actuator（vcs / calendar /
  terminal など）は `actionInput` を宣言してその形を維持する。出力変更の
  ついでに撤去しない。
- **出力（catalog dispatch payload）** — `actuator.dispatch` の `output` は
  **op の結果**であり、one-step の pipeline run レポート（`status` /
  `results` / `context` / `total_steps`）ではない。SDK がレガシー envelope
  を剥がし、`export_as` / `last_capture` / `last_transform` があればその
  channel 値、なければ ad-hoc キー用の branded context patch（例:
  `file:exists` → `exists`）を返す。さらに、handler 出力を dispatch 入力
  context と比較し、正確なレガシー context echo（`{ ...inputContext,
[key]: result }`、1キーの上書きを含む）も畳む。そのキーが宣言 channel
  なら op payload、そうでなければそのキーだけの branded patch を返すため、
  `weekly_face.weekly_face` のような二重包装を防ぐ。エンジンは channel 載せ
  か merge のみ。PTC の `callOp` も同じ channel 値を見る。

follow-up（今回外）: 残る ad-hoc context キーを宣言 channel へ寄せて
context-patch を減らす。`actionInput` は維持。新しい actuator は
context-echo 検出に依存せず、bare op payload か明示的な branded patch を
返すこと。

## 6. 詰まり地図（今回直した箇所）

- playground が正当な step op を拒否（`Machine mode requires --op`）—
  discovery マージ＋ pipeline 受付型の自動包みで解消。
- `pnpm capabilities` が粗い op しか表示しない — `+N step ops` ヒントを追加。
- `pnpm pipeline:promote` が全件失敗 — 刻印する `promotion` キーを
  `pipeline-adf.schema.json` が拒否していた。スキーマと `PipelineAdf`
  契約に `promotion` を許可して解消。
- `pipeline:promote` と `promote-procedure` の混同 — 両方の usage に
  scope を明記。
- accept 後の停滞 — accept 時に `next_steps` を表示し、cowork レビューの
  完了ログにも次行動を記載。
- `--emit-adf` が `pipeline:promote --source-is-public` をそのまま案内 —
  昇格にエンジン実行の `--run <run-id>` が必須化されて失敗する案内だった。
  project-trust → 実行 → `promote --run` の run カード表示＋`--request-trust`
  で承認リクエストを同時発行する形に修正（2026-10-31）。誤記録ステップは
  `--record <name> --drop-last`、確認は `--sessions` / `--show`。
- MCP 面（`kyberion.capability.*`、`actuator.invoke`）が manifest のみ参照で
  pipeline 駆動 actuator の細粒度 op が届かなかった — 2026-10-26 に
  discovery マージ + one-step pipeline envelope 包みで解消。
- エージェントが actuator へ到達する経路の整理は
  [actuator-agent-usage.md](./actuator-agent-usage.md) の
  「Where agents reach actuators」表を参照。既知ギャップ一覧（`actuator_action`
  未配線、mandatory trigger の signal 未到達など）は英語正本 §5 Known gaps。
- tenant playground 試行が非分割 scratch に混ざり、保護 tier 読みで
  `Higher tier required` — scratch を
  `tmp/<tier>/<tenant|shared>/actuator-playground/` に分割し、
  `actuator_playground_worker`（子の `KYBERION_TENANT` は `buildSafeExecEnv`）
  で解消。
- tenant scope 下で `pnpm kyberion approve … project-trust` が
  `CREDENTIAL_BINDING_REQUIRED` — run カードは
  `pnpm kyberion approvals --approve`（TTY）を案内。actuator-only draft は
  WorkItem binding 無しでも stub reasoning に degrade。
- catalog-backed capture が payload を返しても `last_capture` が空 —
  bare payload を `last_capture` / `last_transform`（または `export_as`）へ
  載せるよう修正。envelope ごとチャネルに載せた初版は
  `core:ptc`/`system:json_query` を壊したため、output 形で分岐
  （envelope は `.context` unwrap を維持）。その後 SDK は payload 一本化
  され、envelope は SDK 境界で channel 値 / context patch に正規化
  されます（§5 Dispatch ABI 参照）。
- 別 checkout からの `pipeline:promote --tenant` が ADF / journal /
  personal tenant profile 欠落で失敗 — §2 の tenant 試行メモに同 root・
  profile コピー・`MISSION_ROLE`/`KYBERION_BASE_ROLE` を記載。
