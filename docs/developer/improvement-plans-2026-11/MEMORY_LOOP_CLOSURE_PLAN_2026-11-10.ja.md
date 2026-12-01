---
title: 記憶のループを閉じる計画（スコープ付きの候補と 1 本の取り込み経路）
kind: plan
status: active
last_updated: 2026-11-15
tags: [plan, concepts, memory, distill, promotion, knowledge-index, context-pack, disclosure]
importance: 9
---

# 記憶のループを閉じる計画

決定記録 [Concept Model v2](../../../knowledge/product/architecture/decisions/2026-11-10-concept-model-v2.md) の D8 を実装する計画です。4 本の移行計画の 4 本目です。開示範囲の判定は [スコープ・ID・権限の統合](./SCOPE_IDENTITY_GRANT_CONSOLIDATION_PLAN_2026-11-10.ja.md) の Grant に乗ります。M1 はそれを待たずに始められます。

目標は 2 つです：**改善のループが実際に回ること**と、**開示の範囲が制御できること**。

## 現状（2026-11-10 の調査）

- 学びを捕まえる場所が 9 つ、候補の形式が 3 種類（`MemoryCandidate`、`DistillCandidateRecord`、`OrganizationLearningCandidate`）、キューが 4 つあります。
- 昇格した記録（`knowledge/product/evolution/*/generated/`、`wisdom/generated` だけで 236 件）は、テナントに属さない mission のコンテキストパックに関連性で取り込まれません。
  - `libs/core/knowledge/distill-knowledge-injector.ts` が見るのは、最上位の `distill_*.md` だけです。
  - その `distill_*` の約 70 件は、`knowledge-slices.json` でコーパスから除外されています。
  - つまり、取り込みの経路は実質的に止まっています（コードからの推定で、実行しての確認は M1 の最初に行います）。
- 昇格キュー（`active/shared/runtime/memory/promotion-queue.jsonl`）には 1 行しかありません。
- 「distill」「wisdom」「hint」「memory」「promotion」がそれぞれ複数の意味で使われています。

## 段階

### M1 — ループを閉じる（最優先）

- まず、昇格した記録が次の mission のコンテキストパックに入らないことを、再現テストで確かめる。
- コンテキストパックの取り込みを、ナレッジインデックス（`evolution/**/generated` を含む）からの関連性検索に一本化する。読み手の Grant のスコープ（tier とテナント）で絞り込む。
- `distill-knowledge-injector.ts` と `distill_*` のコーパスを retire する。必要なものだけ選別して移す。
- ループの健全性を測る指標を出す：昇格した件数 → 取り込まれた件数 → 使われた件数（タスクの結果で参照されたもの）。3 段のどれかが 0 のまま続いたら、gate または警告で知らせる。
- 完了条件：昇格した記録が、関連する次の作業のコンテキストパックに入ることを e2e テストで確かめる。指標が報告に出る。

### M2 — 候補を 1 つの型にする（スコープは捕まえた時点で決める）

- `MemoryCandidate` を唯一の候補の型にし、`kind`（lesson、heuristic、process_improvement、hint、…）と `lane` を持たせる。
- **必須項目**：`tier` と entity scope（tenant → org → project → mission）。捕まえた時点で書き、昇格・取り込みのときに推測しない。
- `DistillCandidateRecord` は昇格の受領記録だけにする。組織の学習候補、プロセス改善の提案、実行時のフィードバック、heuristics、trace hint は、このキューに流す。
- 完了条件：キューは 1 つ。スコープのない候補は登録の時点で拒否する（テストで固定）。

### M3 — 用語を分ける（M2 と同時）

- distill：mission から候補を作ること。promote：候補を知識にすること。wisdom：actuator の名前だけ。
- hint は 1 つのランタイムのストアと、そこから生成する `HINTS.md` のビューにまとめる。
- GLOSSARY と registry を合わせ、`memory-candidate` の `lifecycle` を外す。

## 進捗（2026-11-10）

- **M1**：完了。昇格した記録は `findRelevantPromotedKnowledge` でコンテキストパックに入ります。
- **M2（済）**：`MemoryCandidate` に `kind` と `lane` を足し、捕まえた時点で書きます。古い行は読み込み時に補います（スコープは補いません）。confidential と personal の候補は、スコープがないと登録の時点で `MEMORY_SCOPE_REQUIRED` で拒否します（`memory-candidate-capture-scope.test.ts`）。案件の結果、background review、mission の heuristics、レビューで差し戻された学び、知識の不足、curation の助言は、スコープを付けて登録します。`distill-knowledge-injector.ts` は削除し、残っていた 3 か所の呼び出しは promoted の経路に移しました。
- **M2（2 回目、済）**：組織の学習候補とプロセス改善の提案は、`MemoryCandidate` のキューの行になりました（`kind` は `organization_learning` / `process_improvement`、`origin` に元の facade の項目を持ちます）。`pnpm organization learning enqueue|transition` と `pnpm mission improvements --approve|--reject|--apply` は、キューの行を作り、決めます。汎用の昇格（`promoteMemoryCandidateToKnowledge`、`memory-promote-pending`、Concierge の一括昇格）は、`origin` のある行を昇格しません（`MEMORY_PROMOTION_OWNED`）。昇格の経路は学び 1 つにつき 1 本です。古いストア（組織ごとの `learning/<id>/candidate.json` と共有の `coordination/process-improvements/queue.jsonl`）は読むだけにしました。1 リリースの間だけ、`pnpm organization learning migrate` と `pnpm mission improvements --migrate [--write]` が、保留中の項目を記録自身のスコープ（組織の tier・tenant、または mission の状態の tier・tenant）で取り込みます。スコープが決まらない項目（personal の組織の学び、mission の状態がない提案）は `unresolved` に出し、推測しません。適用した作業指示は、共有の場所ではなく、提案の tier・tenant の artifact floor に書きます。
- **M2（2 回目、一部）**：`wisdom:distill` は `DistillCandidateRecord` を読まず、キューの public の行だけから要約を作ります（tenant の学びを共有の要約に混ぜません）。要約の推薦も public で登録します。
- **M2（3 回目、済）**：background review の skill patch / pipeline / 記憶の整理の提案と、実行時のフィードバックの提案も、`MemoryCandidate` のキューの行になりました。background review は `kind: process_improvement`、`origin.record_kind: background_review` で、`pnpm background-review` で決めます。実行時のフィードバックは `kind: execution_feedback`、`origin.record_kind: execution_feedback` で、`pnpm kyberion improvements` で決めます。`origin.decided_via` には、決めるコマンドを書きます。スコープは捕まえた時点で書きます。mission の review では mission の状態の tenant、session の review では session の owner、フィードバックではそのフィードバックのスコープ、dot では charter のスコープを使います。スコープがなければ、提案は登録しません。承認・適用・取り消し・保留・アーカイブ・復元は、キューの行に対して行います（共通の処理は `libs/core/knowledge/facade-proposal-rows.ts`）。session の提案は owner の区画にあるため、正確な `--scope-json` を渡したときだけ見つかります。古い `DistillCandidateRecord` は読むだけにしました。1 リリースの間、`pnpm background-review migrate [--dry-run]` と `pnpm kyberion improvements --migrate [--write]` が、保留中の項目を記録自身のスコープ（mission の状態、または記録の scope）で取り込みます。適用済みでまだ取り消していない patch も取り込むので、あとで取り消せます。スコープが決まらない項目（session の古い提案、スコープのないフィードバック）は `unresolved` に出し、推測しません。`tests/distill-candidate-receipt-boundary.test.ts` が、`DistillCandidateRecord` を書くファイルを固定します。
- **M2（残り、新たに確認）**：前回の記録では、`DistillCandidateRecord` に提案を書く処理は上の 2 つだけとしていました。実際には、ほかにも 4 か所ありました。learning intake（`libs/core/knowledge/reusable-learning.ts`）、service の録画（`libs/core/service/service-distill-candidate.ts`）、ブラウザ拡張（`scripts/browser_bridge_host.ts`）、Concierge の mission seed の昇格と古い記録の判断（`presence/displays/concierge/src/app/api/ops/intelligence/actions.ts`）です。
- **M2（4 回目、済）**：上の 4 か所も、`MemoryCandidate` のキューに書くようにしました。共通の定義は `libs/core/knowledge/reuse-proposals.ts` です。
  - learning intake の計画は `origin.record_kind: learning_intake` の行です。計画自身のスコープで書き、`pnpm kyberion learning prepare --queue` でレビューに回します。レビューと公開のときの照合も、この行を読みます。古い記録は 1 リリースの間、読むだけです。
  - service の手順の候補は `service_procedure` の行で、録画のスコープで書きます。owner のない personal の候補は、登録しないで `MEMORY_SCOPE_REQUIRED` で止めます（以前はスコープなしで保存していました）。
  - mission seed の昇格で作る提案は `mission_seed` の行です。始めた mission の状態の tier と tenant で書き、project がその tenant と組織に属していれば project も付けます。tenant のない非公開の mission では、登録しません。
  - service と mission seed の提案は、Concierge の画面で決めます（`origin.decided_via: concierge`）。ほかの提案は、それぞれのコマンドで決めます。画面は、決める場所を一言で示し、ここで決められるものにだけ昇格とアーカイブのボタンを出します。
  - ブラウザ拡張で完了した実行は、`origin` のない、この端末の owner の personal の学びとしてキューに書きます。owner がいなければ登録しません。決めるのは personal の昇格の経路です。
  - 古い `DistillCandidateRecord` は読むだけの記録です。Concierge は古い記録を判断しません（理由を付けて 409 を返します）。1 リリースの間、`pnpm kyberion learning prepare --migrate [--dry-run]` が、保留中の項目を記録自身のスコープ（記録の scope、計画の scope、または mission の状態）で取り込みます。スコープが決まらない項目（owner を記録していないブラウザの記録、スコープのない service の候補、tenant のない mission の seed）は `unresolved` に出し、推測しません。
  - 境界テストの `PENDING_MIGRATION` は空になりました。受領記録として書くのは `memory-promotion-workflow.ts` だけです。
- **M2（表示の回帰の修正、済）**：前回の変更のあと、background review と実行時のフィードバックの提案はキューの行になったため、Concierge と Presence Studio の一覧に出なくなっていました。どちらの画面も、キューの行を、サーバー側で決めた閲覧者のスコープで絞って表示するようにしました（Concierge は `listReuseProposalsForViewer`、Presence Studio は `/api/distill-candidates`）。personal の行は出しません。古い記録は、その下に記録として表示します。ラベルは ja / en の語彙キーです。
- **M3（済）**：mission distill の識別子とログを用語に合わせました（`loadDistillPolicy` など。古い名前は 1 リリースの間、非推奨の別名として残します）。GLOSSARY の「Promotion (Memory)」「Memory Candidate」を直しました。
- **M3（2 回目、済）**：`wisdom-policy.json` を `distill-policy.json` に、schema を `distill-policy.schema.json` に改名しました（新しいファイルがなければ、古いパスを 1 リリースの間、警告付きで読みます）。`KYBERION_WISDOM_LLM_PROFILE` は `KYBERION_DISTILL_LLM_PROFILE` に改名し、古い名前は 1 リリースの間、非推奨の警告付きで受け付けます（env-registry と生成された設定の文書を更新）。volatile の sidecar の `status: promoted`（推薦しただけの意味）は `nominated` にし、古い値は読み込み時に `nominated` として扱います。hint は下の設計どおり 1 つのストアと生成するビューにしました。
- **完了の合図（一部達成）**：`DistillCandidateRecord` に提案を書く処理はなくなりました。そのため、concept-registry の `memory-candidate` から `lifecycle`（`transitioning`）を外し、GLOSSARY を合わせました。ループの健全性の指標が 0 でないことは、今のところテストの fixture でしか示せていません。実際の運用で 0 でない値が続くかどうかは、まだ確かめていません。
- **健全性の実測（2026-11-15、要対応）**：実際の checkout で `computeMemoryLoopHealth` を 28 日窓で実行したところ、`promoted=348 / retrieved=0 / used=0` で、設計どおり「loop open」の警告が出ました。指標自体は実運用で正しく動いていますが、値が 0 でした。原因は構造的なものです：`recordKnowledgeDelivery` を呼ぶのは worker 派遣（`mission-orchestration-worker-part-context.ts`）、background review、ADF 修復の経路だけで、この checkout では `active/shared/runtime/feedback-loop/` に `knowledge-usage` の aggregate が一度も書かれていません（この期間の mission はすべて direct_cli で、context pack を作る経路を通っていません）。残件は、昇格した記録を direct_cli の作業にも届ける経路を足すか、指標を経路別に分けて「派遣が無いだけ」を「届いていない」と区別するかの判断です。
- **健全性の実測の対応（2026-11-15、済 — MSN-LOOP-DELIVERY-20261115）**：前者を実装しました。`libs/core/mission/mission-operator-knowledge-surface.ts` が mission の goal で `findRelevantPromotedKnowledge` を呼び、上位 3 件を `pnpm mission start` / `kickoff` / `resume` の出力に示します。配信は worker 経路と同じ `recordKnowledgeDelivery` に書くので（`recipient_kind: operator_cli`、snapshot `form: context_string`）、指標の集計はそのまま直接作業の配信を数えます。実測の検証として、適用後の checkout で `pnpm mission resume` を実行し retrieved=0→6（promoted=349、used=0）を確認しました — 開いていたのは配信段だけで、取得段は direct_cli でも閉じました。`used` 段は `recordKnowledgeUsageFeedback`（結果で「使った」と報告する経路）に依存し、worker 経路の報告が前提のため、operator 経路の used 計測は別の検討です。

### M3 の hint の設計（実装前に決めたこと）

- **ストアは 1 つの API と 1 つの schema で、スコープごとに分けて置きます。** `libs/core/knowledge/hint-store.ts` が唯一の読み書きの入口です。置き場所は登録済みのランタイムの root `active/shared/runtime/hints/<tier>/<tenant|shared>/<category>.json` です（storage-layout の `<tier>/<tenant|shared>/`）。public は `public/shared/`、tenant の hint は `confidential/<tenant>/` に置き、共有の場所には書きません。personal の hint は受け付けません（owner ごとの記憶は personal の候補キューに置きます）。
- **スコープは書いた時点で決めます。** 呼び出し側がスコープを渡します（mission の hint は mission の tier と tenant）。渡さない場合は、実行中の credential binding の tenant、なければ public です。推測で tenant を補うことはしません。
- **`HINTS.md` は生成するビューです。** 昇格した hint は、まずストアの `promoted` カテゴリにスコープ付きで書きます。そのあと、そのスコープの `HINTS.md` を新しい 50 件から作り直します。製品の `knowledge/product/governance/HINTS.md` は public の hint だけから、tenant の `knowledge/confidential/<tenant>/evolution/HINTS.md` はその tenant の hint だけから作ります。personal や tenant のない confidential の hint は、製品のビューに出しません（これまでは出ていました）。ビューから外れた節は、これまでどおり archive に移します。
- **古いストアは 1 リリースの間、読むだけにします。** `active/shared/runtime/feedback-loop/hints/` には、もう書きません。スコープを渡さない読み手（ADF の修復など）と、ナレッジインデックスの製品の読み込みだけが、1 リリースの間ここも読みます。既存の `HINTS.md` の節は、最初の生成のときにそのスコープのストアに取り込みます（置き場所でスコープが決まっているので、推測ではありません）。
- **worker の指示に入れる差し戻しの学びは、その mission のスコープの hint だけにします。** これまでは、ほかの tenant の差し戻しも入っていました。

### 直接 CLI 作業からの利用報告（2026-11-22）

`pnpm mission record-evidence … --knowledge-used <CSV>` で、作業に使った昇格済み文書を明示的に報告できます。同じミッション・スコープの operator CLI 配信記録に一致した文書を既存の利用集計に記録します。運用で利用数が継続して計測されることの確認は残っています。

明示的な利用報告は登録済みタスクと配信時の文書版に紐づけます。入口固有の配信先はアダプターから渡し、共通処理は報告を一括照合します。スコープ付きの受領を先に保存し、集計側は文書ごとの反映件数と利用数を同時に更新します。集計に失敗しても再送で再開でき、集計ファイルに受領 ID を蓄積しません。CLI は文書ごとに結果を返し、複数版が配信された場合は `path@snapshot-hash` で指定できます。

個人ティアの直接 CLI 作業では、オンボーディング済みのインストールから有効な個人 NHI を解決し、配信と利用報告をその所有者の区画に保存します。個人 NHI を解決できないセッションには `personal_owner_required` を返します。この経路で配信する文書は、従来どおりプロダクトおよび公開の昇格済み知識です。

隔離環境で設定の dry run・適用、本人承認による有効化、個人 Mission の起動、利用報告と再送までを CLI の入口から検証しました。単独 operator 端末では初回に `recorded`、再送に `already_recorded` を返し、エージェントセッションに戻した場合は `personal_owner_required` を返します。

## 実行結果から次の手順を改善する計画（2026-12-01）

既存の [Organization Work Loop](../../../knowledge/product/architecture/organization-work-loop.md#21-one-model-several-projections) に、結果の観測から手順の改訂と再測定までを接続します。月次決算の起票条件を比較した [PR #1662](https://github.com/famaoai-creator/kyberion/pull/1662) を出発点とします。共通化するのは、元の実行、評価根拠、変更対象の改訂、判断、次の実行結果を参照で結ぶ契約です。各記録の正本と権限判定は既存の所有者が担います。

| 既存経路                                                                                                                                   | 正本から取得するもの                               | 次の判断                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- | -------------------------------------------------------------------- |
| [Dot](../../../knowledge/product/architecture/resident-dot-model.md#the-closed-organization-loop-landed-msn-dot-org-loop-20261004-dl-0111) | WorkItem の実行結果、実行前後の KR、根拠への参照   | Charter に従い、今回の対応を提案する                                 |
| [継続運営](../../../knowledge/product/architecture/continuous-operations-loop.md)                                                          | 観測値、観測時刻、発火時の運用設定、測定証跡       | 同じ指標で改訂前後を測り、継続または再検討を判断する                 |
| Work / Mission                                                                                                                             | 成果物、差し戻し理由、工程とルールの改訂、比較評価 | 有効だった候補を既存のカタログレビューに提出する                     |
| [ナレッジ](../../../knowledge/product/architecture/corporate-memory-loop.md)                                                               | 評価に使った証跡とレビュー判定                     | 再利用可能な教訓を既存の候補キューで審査し、昇格後の配信・利用を追う |
| オントロジー                                                                                                                               | 正本が発行したレコード参照と証跡の改訂             | 承認・適用されたルールと根拠を、閲覧できるスコープで問い合わせる     |

### 実装順と受入条件

1. **既存の記録を対応づける。** 月次決算の差し戻し、Dot の結果、継続運用の観測を一件ずつ追い、実行 ID、工程またはルールの改訂、期待結果、観測結果、証跡参照、判定の取得元を確定する。既存の型付きスコープと独立した tier を引き継ぎ、取得できない改訂や根拠は欠落として扱う。観測の二重記録を避け、同じ入力の再送でも下流の提案が重複しないことを確認する。
2. **同じ観測から今回の対応と手順改訂を試す。** 「差異の根拠不足」の合成事例から、Dot は資料回収を、Work / Mission は次回からの起票条件の改訂を提案する。両提案が同じ証跡改訂を指すことと、候補版が正常案件を保留すると採用候補から外れることを確認する。今回の対応には Charter と通常の実行承認を、定義改訂には既存カタログのレビューを適用する。
3. **学びを昇格し、採用後を測る。** 比較結果と適用範囲を根拠に、教訓を既存の Memory Candidate として提出する。次回は昇格した版の配信と実際の利用を別々に記録する。継続運用は有効な改訂を照合したうえで、新しい事例の差し戻しと不要な保留を測る。知識の利用、ルールの承認、適用の成功、効果の有無を個別に確認する。
4. **オントロジーで説明できるか検証する。** [Tenant Domain Ontology の既存投影と候補評価](https://github.com/famaoai-creator/kyberion/blob/d46494bd4eae1fde74b2502101b73763942ea70e/knowledge/product/architecture/decisions/2026-12-01-tenant-domain-ontology.md) を使い、「この実行に適用された改訂は何か」「誰が何を承認し、実際に適用されたか」「どの証跡と学びを次回に使ったか」を合成の tenant データで検証する。既存の `evidence`、`execution-trace`、`decision-record`、`approval-request` などを先に照合し、業務語彙は tenant の語彙として扱う。知識カードの `about` は検索に使い、関係の候補が正式な事実として読めるようになるには、別途、対象と証跡の改訂に結びついた承認を要する。未承認候補、他 tenant、閲覧範囲外、証跡差し替えの各ケースで回答に混入しないことを確認する。

初回の完了条件は、合成事例一件から二種類の提案と採否、次回の測定、知識の利用を根拠付きで辿れることです。オントロジーの回答は既存の承認や台帳への参照を示し、実行時の許可は従来の権限境界が判定します。実業務への適用と効果の判定は別に記録します。

## 完了の合図

concept-registry から `memory-candidate` の `lifecycle` を外します。ループの健全性の指標が、継続して 0 ではない値を示すことを確認します。
