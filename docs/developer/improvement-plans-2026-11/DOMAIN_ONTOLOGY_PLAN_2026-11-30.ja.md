---
title: テナントのドメインオントロジー構築の計画 (ON-00〜08)
kind: plan
status: partial
last_updated: 2026-12-01
tags: [improvement-plan, 2026-11, ontology, knowledge, concept, retrieval, tenant]
---

# テナントのドメインオントロジー構築の計画 (ON-00〜08)

> **位置づけ**: Kyberion 自身を説明する語彙（概念レジストリ、Intent Domain Ontology、Knowledge Taxonomy）は整っている。一方、**テナントの業務ドメインの概念と関係を作り、検証し、検索や実行に使う仕組み**を、既存の取り込み・承認・検索の部品の上に構築する。
>
> **関連**: [Concept Model v3 の移行計画](./CONCEPT_MODEL_V3_MIGRATION_PLAN_2026-11-29.ja.md) / [記憶のループを閉じる計画](./MEMORY_LOOP_CLOSURE_PLAN_2026-11-10.ja.md) / [情報資産のスコープモデル](./INFORMATION_ASSET_SCOPE_MODEL_DESIGN_2026-11-05.ja.md) / [重複概念の切り出し計画](../improvement-plans-2026-10/CONCEPT_CONSOLIDATION_PLAN_2026-10-21.ja.md) / [concept-registry-workflow](../../../knowledge/product/governance/concept-registry-workflow.md)
>
> **起票日**: 2026-11-30 / **状態**: partial（実装・合成データでの検証済み。機密業務データでの運用評価は未実施）

---

## 0. 結論

1. **3 つの層に分ける。** 上位オントロジー（全テナント共通の型）は `knowledge/product/`、テナント固有のドメインオントロジーは `knowledge/confidential/{tenant}/ontology/`、テナント間の対応付けは仲介と監査を通す。共有プレフィックス（`tenant_scope.shared_prefixes`）には置かない。
2. **語彙（SKOS-lite）から始め、制約（shape）は必要な分だけ足す。** OWL の推論器は入れない。
3. **受け入れ基準は Competency Question（CQ）にする。** CQ は「このオントロジーが答えられるべき問い」。固定データで期待する回答・出典・版と照合し、CQ で必要性を示せる概念や関係を追加する。
4. **抽出は候補、確定は承認。** 文書から抽出した概念と関係は、既存の記憶の候補キューと昇格手順に乗せる。関係 1 本ごとに出典を持たせる。
5. **ナレッジカードに型付きリンクを足し、検索で近傍をたどる。** 類似度だけの検索を、関係をたどって文脈を広げる検索に拡張する。
6. **新しい並列の定義は作らない。** 「Ontology」を概念レジストリに 1 項目として登録する。既存の各仕組みは共通の概念 ID を参照する。定義、実行ルール、業務事実はそれぞれ既存の正本が管理する。

---

## 1. 前提となる事実

| 事実                                                                                                                                                   | 出典                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Intent Domain Ontology は、利用者の意図を実行形・ミッション種別・アクチュエータ・証跡要件に対応付ける。網羅性はゲートで検査している                    | `knowledge/product/governance/intent-domain-ontology.json`、`scripts/check/check_intent_domain_coverage.ts`                                    |
| 概念レジストリは各語に定義、正典ドキュメント、担当モジュール、`not_to_confuse_with`、ライフサイクルを持つ。重複定義はゲートで防いでいる                | `knowledge/product/governance/concept-registry.json`                                                                                           |
| Knowledge Taxonomy は kind / authority / scope と、ディレクトリごとの既定値を持つ                                                                      | `knowledge/product/governance/knowledge-taxonomy.json`、`libs/core/knowledge/knowledge-taxonomy.ts`                                            |
| 取り込みは文書をナレッジカード候補に変換する。frontmatter は taxonomy から自動生成し、関係を表す項目はない（`tags` はフラットな配列）                  | `libs/actuators/ingest-actuator/src/normalize-card.ts`、`knowledge/product/schemas/knowledge-card.schema.json`                                 |
| ナレッジの検索はチャンク単位の埋め込みとキーワードで行う。概念間の関係はたどらない                                                                     | `libs/core/knowledge/knowledge-index.ts`（`queryKnowledge`）                                                                                   |
| 人（ステークホルダー）単位の Relationship Graph があり、自動更新は `pending_suggestions` に退避し手動を優先する。`relationships/` は共有プレフィックス | `libs/core/organization/relationship-graph-store.ts`、`knowledge/product/orchestration/relationship-graph-protocol.md`、`security-policy.json` |
| グラフ形の中間表現は既に複数ある（コードグラフ抽出、Terraform トポロジ、図のグラフ）                                                                   | `libs/actuators/modeling-actuator/src/code-graph/`、`topology-ir.ts`、`knowledge/product/schemas/diagram-graph.schema.json`                    |
| 記憶の候補キュー、昇格、出典記録、スコープ付き学習の承認が実装済み                                                                                     | `libs/core/knowledge/memory-promotion-queue.ts`、`memory-provenance.ts`、`scoped-learning-approval.ts`                                         |
| golden scenario の判定と保守の仕組みがある                                                                                                             | `libs/core/knowledge/golden-scenario-verdict.ts`、`golden-scenario-maintenance.ts`                                                             |
| Concept Model v3 で Project / Deliverable / Asset / Objective が移行中（`transitioning`）                                                              | [ADR](../../../knowledge/product/architecture/decisions/2026-11-29-concept-model-v3-project-deliverable-asset.md)                              |

**足りないもの**

- テナント固有の概念クラス・関係（述語）・インスタンス・制約を宣言する場所とスキーマ
- 文書から概念と関係を抽出し、承認を経て確定させる流れ
- ナレッジカード同士を「何についての文書か」「何と何がどういう関係か」で結ぶ型付きリンク
- オントロジーの良し悪しを判定する基準（何に答えられれば十分か）

---

## 2. モデル

### 2.1 層

| 層                   | 置き場所                                    | 内容                                                               | 書き込み                   |
| -------------------- | ------------------------------------------- | ------------------------------------------------------------------ | -------------------------- |
| 上位オントロジー     | `concept-registry.json`                     | 全テナント共通の型。Organization、Project、Deliverable、Asset など | 製品の変更（PR）           |
| ドメインオントロジー | `knowledge/confidential/{tenant}/ontology/` | テナントの業務の概念・関係・制約・CQ                               | 承認済みの昇格のみ         |
| アラインメント       | 両テナントの承認台帳と仲介監査チェーン      | テナント間の `exactMatch` / `closeMatch`                           | 両テナントの承認と監査記録 |

上位オントロジーの型は Concept Model v3 の用語に合わせる。v3 の移行中に別名を作らない。

### 2.2 要素（JSON、SKOS-lite と shape）

```
concept:
  id:            <tenant>:<slug>                 例 acme:purchase-order
  pref_label:    { ja: 発注書, en: Purchase Order }
  alt_labels:    { ja: [注文書, PO] }
  definition:    1〜3 文
  broader:       [concept id]                     上位概念（上位オントロジーの型も可）
  related:       [concept id]
  status:        candidate | ratified | deprecated
  provenance:    [{ asset_ref, evidence_id, source_revision, excerpt_ref, extracted_by, confidence?, recorded_at }]

relation_type:
  id:            <tenant>:<slug>                 例 acme:approved-by
  domain / range: concept id
  cardinality:   0..1 | 1 | 0..n | 1..n
  inverse:       relation_type id（任意）

assertion:                                        関係 1 本
  subject / object: { kind: concept | record, concept_ref, record_ref? }
  predicate:       relation_type id
  valid_from / valid_to                           任意の UTC ISO 日時。開始を含み終了を含まない
  provenance:    上と同じ形

shape:                                            制約
  target:        concept id
  rules:         [{ path: relation_type id, min, max, datatype }] # datatype: concept | record

competency_question:
  id, question, structured_query, fixture_revision  # 問い合わせに as_of を指定可能
  expected: [{ answer_id, source_ref, source_revision }] # [] は該当なしまたは保留
  covers: [concept / relation_type id]
```

- ID はテナント接頭辞を持つ。予約名（`RESERVED_SCOPE_NAMES`）は接頭辞に使えない。
- 値の検証は JSON Schema で行う。shape の評価は TypeScript の op で行い、パイプラインの `core:transform` に書かない。
- 保存は既存のロック付きレコードストアと `secure-io` を使う。

### 2.3 ナレッジカードとの結び付き

`knowledge-card.schema.json` に任意項目を 2 つ足す。

```yaml
about:
  - kind: tenant
    id: acme:purchase-order
relations:
  - subject:
      kind: record
      concept: { kind: tenant, id: acme:purchase-order }
      recordRef: PO-123
    predicate: { kind: tenant, id: acme:approved-by }
    object:
      kind: record
      concept: { kind: tenant, id: acme:member }
      recordRef: 'user:aya'
    source_revision: v3
```

`source_revision` には取り込み元の版を指定する。この例では、認可済みの内部アダプターから `acme` のテナント全体で使える語彙を渡す。公開カードに主題を付ける場合は、例として `about: [{ kind: product, id: approval-request }]` を使える。既存カードの `tags` と分類項目は引き続き利用できる。

---

## 3. 施策

| ID    | 施策                                                                                                                                                             | 完了を確認する証拠                                                                             |
| ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| ON-00 | 決定記録（ADR）を起こし、概念レジストリに `ontology`・`competency-question` を登録する。既存の 3 つの語彙との関係を `not_to_confuse_with` で明記する             | 概念レジストリのゲート通過。用語集に定義が 1 か所だけある                                      |
| ON-01 | ドメインオントロジーの保存スキーマ（2.2）を追加し、上位型は既存レジストリ ID で参照する                                                                          | スキーマのテスト。上位の型が Concept Model v3 の既存レジストリ ID を参照することをテストで検査 |
| ON-02 | テナントのオントロジーを照会し、手入力した候補をテナント内で評価する facade。確定は ON-05 から                                                                   | 別テナントの拒否、予約名の拒否、`secure-io` 以外の経路がないことのテスト                       |
| ON-03 | CQ の登録と評価。固定入力で回答 ID・出典・版・保留を照合し、未使用の概念を報告する                                                                               | CQ のカバー率レポート。未使用概念の検出テスト                                                  |
| ON-04 | 取り込みで概念と関係の候補を抽出する op（wisdom 系、推論バックエンド使用）。結果は `status: candidate` で候補キューに入れる。`knowledge/` へは直接書かない       | stub バックエンドでの決定的テスト。出典の欠けた候補を拒否するテスト。PII ゲートを通ること      |
| ON-05 | 候補の承認と昇格。既存の `memory-promotion-queue` と `scoped-learning-approval` に乗せ、承認で `ratified` に変える。自動抽出と手動編集が衝突したら手動を優先する | 承認なしに `ratified` にならないテスト。承認者と出典が記録に残ること                           |
| ON-06 | shape の検証。違反を診断形式（`what — why \| next \| evidence`）で報告し、修復候補を出す                                                                         | 必須関係の欠落・型違い・多重度違反のテスト                                                     |
| ON-07 | 根拠付きの読み取り照会を先行する。運用評価後にカードの `about` / `relations` と、可視関係をたどる検索を検討する                                                  | 近傍の拡張でテナント境界を越えないテスト。既存の検索評価（hit rate）が下がらないこと           |
| ON-08 | テナント間アラインメント。対応付けは仲介された要求として扱い、両テナントの承認と監査記録を必須にする                                                             | 片側承認での拒否。監査記録の存在。アラインメントを通じた本文の読み出しが起きないこと           |

---

## 4. 段階と判断基準

| 段階 | 対象                          | 到達点                                                                                                                                                       |
| ---- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | ON-00〜03                     | 既存概念 ID を参照し、概念への業務ルールと実体への観測事実を区別する。手入力は候補として CQ 評価できる。                                                     |
| 2    | ON-07 の読み取り部分          | 1 テナント・1 業務で、既存の Decision Ledger と Approval を根拠付きで照会する。操作は既存画面または CLI の読み取り経路に載せ、既存検索と同じ課題で比較する。 |
| 3    | ON-04〜06 と ON-07 の検索拡張 | 段階 2 の効果と維持負担を見て着手する。承認は候補差分・出典の版・公開先スコープを束縛し、確定時に再検証する。                                                |
| 4    | ON-08                         | 単一テナントの運用が成立し、テナント間の具体的な CQ が確認できたら判断する。                                                                                 |

### 実装済みの試作と測定

[ADR と再現手順](../../../knowledge/product/architecture/decisions/2026-12-01-tenant-domain-ontology.md)に、共通概念参照・可視性・履歴・出典の契約を記録した。現行 Ledger を使った Decision と、現行契約の合成 Approval で 12/12、発注の合成データで 8/8 の CQ が期待どおり。権限外の断片を追加しても各ケースで結果は同じだった。Decision・Approval の出典を求める 7 問では、現行検索の先頭出典は 6/7 一致した。構造化照会の結果と文書順位は別の指標として扱う。

ON-01〜03 と ON-06 のうち、候補 JSON の厳格な検証、認可済みスコープ内での手入力候補の試算、CQ の完全一致と未使用語彙の報告、関係の最小・最大多重度と型の診断を実装した。候補評価は、現在のスコープから見える所有者側フィクスチャの SHA-256 を `fixtureRevision` として返す。CQ に `fixture_revision` を指定すれば、別の版で実行した場合は不合格になる。時間に依存する CQ では `as_of` も指定する。`covers` には検証したい概念・関係型を追加でき、登録された語彙数と合格した質問で検証できた語彙数を候補の総数とともに報告する。JSON Schema は検証と同じ定義から出力できる。候補は認可済みの作業スコープ内で不変の版として保存・再読込できる。shape の任意の `datatype` では端点の種類（`concept` / `record`）を検証する。違反時は、不足した関係の根拠の追加や、制約に合う参照先への修正など、理由に応じた作業を `next` に返す。 `relation_types` を宣言すると、始点と終点の概念を検証し、候補のアサーション・CQ・shape が参照する始点ごとに異なる終点の数を数える。逆関係の定義は始点と終点が逆であることを検証する。逆向きの事実を登録する場合も出典を持つアサーションが必要になる。概念の `related` は同一テナントまたは公開プロダクトの解決可能な概念を参照する。候補の状態は既定で `candidate` になり、承認済みの版を開くと `ratified` になる。廃止指定を承認した場合、過去の事実を参照するために `deprecated` の ID を解決できる。廃止した ID は新規のナレッジカードの概念リンクに使えない。取り込み抽出では検証済みの抜粋位置を、出典の ID・版とともに概念と関係に記録する。抜粋位置は PII 処理後のテキスト上の UTF-16 オフセットと長さで、抜粋本文は保存しない。承認と読込時に出典の可視性と版を照合する。日時のある事実は、問い合わせと近傍探索の `as_of` 時点で有効なものを返す。省略時はグラフを開いた時点を使う。承認済みの版は、承認者の現行権限と出典を再検証して作業範囲内に保存し、承認記録に使用済みの効果を記録する。

### 候補抽出の接続

Wisdom の内部アダプターは、認可済みの作業スコープで出典の内容ハッシュ、引用、端点を検証し、既存の候補保管へ保存し、抽出結果が空でなければメモリ昇格キューに登録する。承認要求は別途作成する。推論前後に PII 検査を通す。取り込み後は、資産 ID と版から台帳の現行レコードを取得し、着地したカードの内容ハッシュと照合する。台帳に記録した来歴参照を候補の出典として使う。取り込み済みカードの来歴の `recorded_at` は台帳の取り込み日時を使う。同じ資産版を同じ作業スコープで再処理し、同じ抽出結果が出た場合は既存の候補版を再利用する。ADF では `ingest:commit` の成功後に `wisdom:ontology_candidate_extract` を呼び出し、重複で着地しなかったときは抽出をスキップする。

### ナレッジカード接続

ON-07 の直接照会を実装した。Taxonomy が分類を決め、カードの `about` は型付き概念 ID で主題を示す。保存時に、概念の存在、公開範囲、正規化済みメタデータと保存内容の一致を検証する。`relations` は主語・述語・目的語・出典版を持つ候補であり、検索中に確定へ昇格しない。直接照会は可視カードだけを対象にする。コアの関係探索は可視性と出典版を検証済みの確定関係をたどり、到達先ごとに最短経路と各辺の根拠を返す。探索の深さと件数に上限を設ける。

表記の異なる合成カード4件を同一条件で測った結果、期待する根拠が上位3件に含まれたのはキーワード検索0/4、概念直接照会4/4だった。機密カードを同じ評価インデックスに追加しても公開照会の集合・順序・件数は4/4で一致した。測定では概念 ID を事前に与えた。自然文から ID を選ぶ精度と、実務で根拠に到達する時間は別に測る。

### 既存の公開カードでの検索試行

現在のチェックアウトに同梱された公開カードで順位を再現するには、コアをビルドして次を実行する。比較は公開データのみで、キーワード検索では埋め込みを使わない。

```sh
node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts --public-cards
```

公開の手順書3件に、主題と一致する既存の製品概念 ID を1件ずつ `about` に付けた。各方式は `wisdom:knowledge_search` の `tier: public`、`limit: 3` で実行した。下表の質問を `query`、概念 ID を `about` にそれぞれ指定する。

| 質問                                                 | 概念 ID    | 期待する出典                                                     | キーワード順位 | 概念順位 |
| ---------------------------------------------------- | ---------- | ---------------------------------------------------------------- | -------------- | -------- |
| 社内で使われている未登録の外部サービスを洗い出すには | `asset`    | `public/procedures/system/external-asset-inventory.md`           | 1              | 1        |
| 設計と試験の実施結果を検収用にまとめるには           | `evidence` | `public/procedures/service/deliver-design-spec-and-test-pack.md` | 2              | 1        |
| 端末を切り替えても同じ画面の状態を引き継ぐには       | `surface`  | `public/procedures/system/cross-device-handoff-operations.md`    | 上位3件外      | 1        |

付与前の概念照会は0/3、付与後は3/3で期待する出典が1位だった。キーワード検索は付与の前後とも上位3件で2/3。ローカルで各方式・各質問を1回ウォームアップ後に3回計測した。付与後の質問別中央値はキーワード375〜393 ms、概念照会44〜52 ms。概念 ID は事前に指定しており、ID の選択時間と文書を開いて判断する時間は計測していない。

### 運用パイロットの受け入れ基準

- 同じ固定課題について、既存の検索・画面と根拠付き照会を比較する。課題ごとに期待する決定 ID、版、出典、保留の要否を先に記録する。
- 根拠に到達するまでの時間、旧版・未確定・権限外の記録を回答に使った件数、正しく保留した件数、語彙と関係の維持作業時間を記録する。
- 関係・端点・出典の可視性を探索前に判定する。権限外の関係を加えても、結果集合・順序・件数を変えないことを必須とする。
- 旧版・未確定・権限外を現行の確定事実として扱わないことを必須とし、時間または正しい保留件数に改善が確認できた場合に自動抽出・昇格を検討する。結果に、試行件数と実データか合成データかを明記する。

#### 運用パイロットの再現手順

1. 対象業務を 1 つ選び、`pnpm scope show --json` で業務データを読む機密ミッションのスコープを確認する。資料や計測記録は同じ業務の機密スコープに置く。
2. 評価者と照会担当者を分ける。評価者は質問と期待結果を先に固定する。現行の決定、旧版の履歴、承認済み、未確定、根拠失効、権限外を含める。現行か履歴か、期待する ID・版・出典、保留の要否を各課題に記録する。権限外のケースは、そのレコードを読める評価者が確認し、照会担当者に内容を渡さない。
3. 照会担当者は各課題を通常の検索または画面と、根拠付き CLI の両方で実施する。操作の慣れが一方に偏らないように実施順を入れ替える。質問を提示した時点から、根拠を開いて ID と版を確認するか、保留を決めるまでを計測する。CLI では [Decision と Approval の照会手順](../../../knowledge/product/architecture/decisions/2026-12-01-tenant-domain-ontology.md)を使う。
4. 方式ごとに課題 ID、実データか合成データか、照会結果、根拠確認までの秒数、現行事実として誤採用した旧版・未確定・権限外の種別を記録する。課題の準備と語彙・関係の登録、修正、廃止にかかった時間は別に記録する。検索が文書を提示しただけの場合は、担当者がそれを根拠として採用したときだけ誤採用に数える。
5. 許可された範囲で各方式の件数、正しい根拠への到達数、正しい保留数、誤採用数、時間の中央値と維持作業時間を集計する。既存検索と根拠付き照会で同じ課題を使い、失敗や保留も集計対象に含める。公開できるのは機密の質問・根拠・識別子を含まない集計値だけとする。

合成フィクスチャの再現には `node --import ./scripts/ts-loader.mjs scripts/eval/domain-ontology/run.ts` を使う。このコマンドが記録するのはプロセス内の照会時間で、運用パイロットでは操作と根拠確認までを計測する。

---

## 5. 非目標

- OWL の推論器、RDF ストア、SPARQL エンドポイントの導入。必要が出た時点で、JSON から RDF/Turtle への書き出しを別施策として検討する
- 既存の概念レジストリ・Intent Domain Ontology・Relationship Graph の、本計画内での置き換え
- 上位オントロジーへのテナント固有の概念の追加

## 6. リスクと対策

| リスク                                             | 対策                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| LLM の抽出で誤った関係が確定する                   | 候補と確定を分け、承認を必須にする。出典と信頼度を関係ごとに残す                                     |
| 概念が増え続け、使われない                         | CQ に使われない概念を ON-03 で報告し、定期的に `deprecated` にする                                   |
| 近傍の拡張で別テナント・上位 tier の情報が混ざる   | 探索前に関係・端点・出典の可視性を確認する。不可視の関係は順位・件数にも反映しない（ON-07 のテスト） |
| 上位オントロジーが Concept Model v3 の移行とずれる | 上位の型は概念レジストリの ID を参照し、文字列で複製しない                                           |
| 共有プレフィックスに置いてテナント境界を越える     | ドメインオントロジーは `knowledge/confidential/{tenant}/` に限定し、tier-guard で検査                |

## 7. 残る運用評価と設計判断

- 抽出は `wisdom:ontology_candidate_extract` が担当する。取り込みは確定済み資産の ID と版を渡す。
- テナント間アラインメントは、両テナントの承認台帳に概念 ID と対応種別を記録し、仲介監査に照合したダイジェストを保存する。実業務に適用する判断は運用パイロットの結果と具体的なテナント間 CQ に基づく。
- Relationship Graph の人物ノードをテナントの Person インスタンスとして扱うか、自然文から構造化問い合わせへの変換を追加するかは、今後の設計判断とする。
