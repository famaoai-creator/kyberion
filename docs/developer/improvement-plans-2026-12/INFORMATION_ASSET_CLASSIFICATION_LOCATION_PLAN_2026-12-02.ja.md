---
title: 情報資産の分類・所在・来歴をつなぐ計画 (IAC-00〜09)
kind: plan
status: partial
last_updated: 2026-12-03
tags:
  [
    improvement-plan,
    2026-12,
    information-assets,
    classification,
    location,
    provenance,
    ingest,
    governance,
  ]
importance: 7
---

# 情報資産の分類・所在・来歴をつなぐ計画 (IAC-00〜09)

> **位置づけ**: [情報資産カタログ・収集・dots intake 統合実装計画](../improvement-plans-2026-11/INFORMATION_ASSET_INTAKE_IMPLEMENTATION_PLAN_2026-11-02.ja.md)（IA-01〜14、completed）で「所在を登録し、取得し、仕事にする」仕組みはできた。[情報資産のスコープモデル](../improvement-plans-2026-11/INFORMATION_ASSET_SCOPE_MODEL_DESIGN_2026-11-05.ja.md)（completed）で「誰が管理し、誰に見せ、何を派生させてよいか」も決まった。本計画は、その上で欠けている **「その情報は何か（分類と重要度）」** を足し、所在台帳・取込の来歴台帳・Concept Model v3 の Asset を一本につなぐ。新しい汎用ストアは作らない。

## 0. 結論

1. **情報資産を 4 つの軸で表す。** 分類（何か）・所在（どこにあるか）・取得経路（どう取るか）・来歴（いつ何が入ったか）。今は所在と取得経路が 1 レコードに固定で結びつき、分類は存在せず、来歴は所在を参照していない。
2. **分類（Information Class）を新しい概念として 1 か所に定義する。** 製品共通の基本分類を `knowledge/product/` に置き、テナント固有の細分類は [ドメインオントロジー](../improvement-plans-2026-11/DOMAIN_ONTOLOGY_PLAN_2026-11-30.ja.md)の `broader` 関係で拡張する。分類は重要度・tier の上限・保持期間の参照を持つ。
3. **既存の `asset_type` は「分類に対して流す業務の種類」として残す。** `customer.request` などは分類ではなく取得の契機である。各 `asset_type` に対象の分類を 1 つ持たせ、ID は変えない。
4. **自動取得しない所在を登録できるようにする。** 同じ組織台帳に棚卸しの配列 `inventory[]` を足し、接続（binding）なしで場所を登録できるようにする。手作業の棚卸しの結果を台帳に載せる入口になる（2.3 の実装時の変更を参照）。
5. **所在を Asset（Concept Model v3）に、来歴を所在に結ぶ。** 所在は自分を持つ Asset を参照し、取込の来歴台帳の行は所在と分類を参照する。v3 の Asset ストアが揃うまでは、組織のサービス ID を参照先として使う。
6. **受け入れ基準は Competency Question（CQ）にする。** 「請求書はどこに届き、どこに保管され、自動取得されているか」に台帳だけで答えられることを完了条件とする。

---

## 1. 前提となる事実

| 事実                                                                                                                                                      | 出典                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 所在台帳は組織ごとの `information-assets.json`。`pnpm organization information-assets list/resolve/save/remove/collect/work/commitments` で操作する       | `libs/core/information-assets/`、`knowledge/product/governance/information-assets-runbook.md`                                                         |
| location は `binding_id`・`service_id`・`collector_id`・`selectors` を必須とする。接続のない所在は登録できない                                            | `knowledge/product/schemas/information-asset-catalog.schema.json`                                                                                     |
| 登録済みの `asset_type` は `customer.request`・`code.review_request`・`workflow.approval_request`・`calendar.meeting` の 4 つ。重要度や機密性の項目はない | `knowledge/product/orchestration/information-asset-types.json`、`information-asset-types.schema.json`                                                 |
| 実装済みの collector は `gmail.history`・`google_calendar.events`・`jira.issues` と GitHub 系                                                             | `libs/core/information-assets/`、IA-05〜07                                                                                                            |
| catalog の `assets` は納品物の来歴（delivery receipt、repository proof）を記録する用途で、分類は持たない                                                  | `information-asset-catalog.schema.json` `definitions/asset`                                                                                           |
| 取込の来歴台帳はテナントごとの append-only JSONL。`source_system` は `file` / `mission-evidence` / `scratch` などで、`source_id` は自由記述               | `libs/core` の ingest-asset-ledger、`knowledge/confidential/{tenant}/_ledger/assets.jsonl`                                                            |
| IA 計画は「所在定義と取得済み成果を分離し、source/version/asset provenance ref で結ぶ」としたが、手動取込（`knowledge:ingest`）の経路には所在の参照がない | IA 計画「構成と正本」6                                                                                                                                |
| Concept Model v3 で Asset は「プロジェクトより長く残る、管理の単位。入れ子にできる」と定義され、移行中（`transitioning`）                                 | [ADR](../../../knowledge/product/architecture/decisions/2026-11-29-concept-model-v3-project-deliverable-asset.md) D3、`concept-registry.json` `asset` |
| プロジェクト作成時に `project-os/02_define/information-asset-registry.md` が雛形から生成されるが、所在台帳とはつながっていない                            | `knowledge/public/templates/blueprints/information-asset-registry.md`                                                                                 |

### 2026-12-02 時点の実インストール調査（テナント名は伏せる）

- すべてのテナント組織で、所在台帳の登録は 0 件（catalog version 0）。
- 組織が所有する service binding（`owner_kind: organization`）は 0 件。Google Workspace / Jira の binding もない。
- 取込の来歴台帳には 3 テナントで計 84 行ある。いずれの行も所在を参照しておらず、取得元は自由記述。
- 「どこに何があるか」の実データは、ミッション成果物の手作業の棚卸し（クラウドストレージのフォルダ地図、課題管理・Wiki のプロジェクト一覧）として存在する。ただし台帳の形式ではない。
- プロジェクトの情報資産台帳（md）は雛形のまま、記入された行がない。
- 業務側では「影響を受ける情報資産の重要度を、リスク判定の軸に加える」という方針が出ている。今の Kyberion には重要度の受け皿がない。

**足りないもの**

- 情報が「何であるか」と、その重要度・保持期間を宣言する場所
- 接続のない所在を登録する方法
- 所在と、それを持つ Asset（サービス・リポジトリ・データセット）との結びつき
- 取込済みの資料から所在と分類へたどる参照
- 分類ごとの所在・取得状況・取込件数を横断で見る照会

---

## 2. モデル

### 2.1 4 つの軸

```
 分類 (Information Class)        所在 (Location)                  取得経路 (Acquisition)          来歴 (Provenance)
 ───────────────────────        ──────────────────────          ──────────────────────          ─────────────────
 何か・重要度・tier 上限・保持   どこに・入れ物・所有 Asset        binding・collector・鮮度         取込の来歴台帳の行
 knowledge/product/ + テナント  organization information-assets   同じ location レコード            _ledger/assets.jsonl
 ontology で細分類              （既存）＋ inventory[]               （変更なし）                       （参照を追加）
```

| 軸       | 問い                                | 正本                                                       | 本計画での変更                                                       |
| -------- | ----------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------- |
| 分類     | これは何か。どれだけ重要か          | 新設 `information-classes.json`（製品）＋テナント ontology | 新設（IAC-01）                                                       |
| 所在     | どこにあるか。誰の Asset に属するか | 組織の `information-assets.json`                           | `information_classes`・`asset_ref`・`container` を追加（IAC-03, 04） |
| 取得経路 | どう取るか。どれだけ新しいか        | 同じ location レコード（`binding_id`・`collector_id`）     | 変更なし。接続のない場所は `inventory[]`（IAC-03）                   |
| 来歴     | いつ、どの版が、どこから入ったか    | 取込の来歴台帳                                             | `location_ref`・`information_class` を追加（IAC-05）                 |

スコープ（管理・開示・加工）は[スコープモデル](../improvement-plans-2026-11/INFORMATION_ASSET_SCOPE_MODEL_DESIGN_2026-11-05.ja.md)のまま変えない。分類の `tier_ceiling` は、そのモデルの「tier = 開示と加工の上限を決める分類ラベル」をそのまま使う。

### 2.2 分類（Information Class）

```json
{
  "class_id": "finance.invoice",
  "title": "請求書",
  "aliases": ["invoice", "請求書", "ご請求書"],
  "broader": "finance.accounting-record",
  "default_importance": 3,
  "tier_ceiling": "confidential",
  "contains_personal_data": "possible",
  "retention_ref": "accounting-records",
  "legal_basis": ["電子帳簿保存法"],
  "description": "取引先から受け取る、または発行する請求書。"
}
```

- 製品共通の基本分類は 20 個以内から始める（初版は 18 個）。CQ で必要性を示せる分類だけを足す。候補は次のとおり：連絡・依頼、議事録、契約書、請求書・会計記録、設計書・仕様、ソースコード、運用記録・ログ、障害・インシデント記録、個人データ（顧客・従業員）、認証情報（取込禁止の印として）、提案・営業資料、経営・会議資料。
- テナント固有の細分類は ON-01 のドメインオントロジーに置き、`broader` で基本分類を参照する。製品側にテナント固有の分類を書かない。
- `default_importance` は 1〜4。組織は所在ごとに上書きできる（IAC-03）。重要度はリスク判定と優先度の入力であって、**アクセス制御には使わない**。アクセスは引き続き tier・スコープ・権限が決める。
- `retention_ref` は `storage-retention-catalog.json` の既存エントリを参照する。分類側で保持期間を重複定義しない。

### 2.3 所在の拡張と棚卸し

> **実装時の変更（2026-12-03）**: 当初は location に `collector_id: manual` を足し、`binding_id` を条件付きで不要にする案だった。実装前の調査で、`binding_id` は collector・dots intake・concierge など約 25 ファイルが前提にしていると分かった。そこで、接続のない所在は同じ組織台帳の別の配列 `inventory[]` に置く形に変えた。collector は `locations[]` だけを読むので、取得経路には影響しない。

接続済みの所在（`locations[]`）には、任意の項目を 3 つ足す。

```json
{
  "location_id": "invoice-mailbox",
  "asset_type": "customer.request",
  "information_classes": ["finance.invoice"],
  "asset_ref": { "kind": "organization_service", "id": "back-office" },
  "importance": 3,
  "scope": { "tenant_slug": "acme", "organization_id": "acme" },
  "binding_id": "acme-google-workspace",
  "service_id": "google-workspace",
  "collector_id": "gmail.history",
  "selectors": { "query": "to:invoice@example.com has:attachment" },
  "tier": "confidential",
  "authoritative": true,
  "freshness_seconds": 86400,
  "enabled": true,
  "version": 1,
  "updated_at": "2026-12-02T00:00:00Z"
}
```

手作業の棚卸しで分かった場所は `inventory[]` に登録する。

```json
{
  "inventory_id": "shared-root-design-docs",
  "scope": { "tenant_slug": "acme", "organization_id": "acme" },
  "title": "設計書の共有フォルダ",
  "information_classes": ["design.spec"],
  "container": { "kind": "storage_folder", "provider": "box", "ref": "<folder-id>" },
  "asset_ref": { "kind": "organization_service", "id": "customer-app" },
  "importance": 3,
  "tier": "confidential",
  "authoritative": true,
  "reviewed_at": "2026-11-10T00:00:00Z",
  "review_interval_seconds": 7776000,
  "enabled": true
}
```

- 棚卸しは `reviewed_at` と `review_interval_seconds`（1 日以上）を必須にする。後から collector で取れるようになったら、`location_id` で接続済みの所在に結ぶ。結ばれた所在は、link を外すまで削除できない。
- `container.kind` は列挙型にする：`mailbox_query`・`calendar`・`storage_folder`・`wiki_space`・`issue_project`・`repository`・`filesystem_path`・`database`・`other`。`container`・`title`・`notes` に認証情報らしい値（URL の userinfo、token 系のクエリ、Bearer、主要クラウドの鍵の形、秘密鍵）があれば保存を拒否する。
- `asset_ref.kind` は `asset`（組織台帳の `assets[]`。v3 の Asset）と `organization_service`（組織のサービス）を受け付ける。`asset` は存在を検査する。`organization_service` は P1 では形式だけを検査する。
- 取込禁止の分類（`ingest: forbidden`、例: `credential.secret`）は棚卸しにだけ付けられ、接続済みの所在には付けられない。
- テナント分類は組織台帳の `classes[]` に置く（2.2）。製品の分類 ID を上書きできず、上位分類の未指定項目を引き継ぐ。個人データの有無と取込可否は、厳しくする方向にだけ変えられる。

### 2.4 来歴の参照

取込の来歴台帳の行に、任意の項目を 2 つ足す。

```json
{
  "location_ref": { "location_id": "invoice-mailbox", "version": 1 },
  "information_class": "finance.invoice"
}
```

- `knowledge:ingest` と `pnpm ingest` に `--location-id` と `--information-class` を加える。指定された所在は、同じテナント・組織の catalog に存在することを取込前に確かめる。存在しなければ取込を止める（推測で埋めない）。
- 既存行の後付けはしない。参照のない行は IAC-07 の照会で「未結合」として数える。
- collector 経由の取得は、既存の observation / coverage 来歴（IA-12）にすでに location が載っている。そちらは変えない。

---

## 3. 施策

| ID     | 施策                                                                                                                                                                                                                               | 完了を確認する証拠                                                                                                                     | 依存            |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| IAC-00 | 決定記録（ADR）を起こし、概念レジストリに `information-class` を登録する。`not_to_confuse_with` に `asset`（v3）、`information-asset-type`（業務の契機）、`ontology` の概念クラス、knowledge taxonomy の `kind`、`tier` を明記する | 概念レジストリのゲート通過。用語集に定義が 1 か所だけある                                                                              | —               |
| IAC-01 | 分類カタログのスキーマ（2.2）と製品共通の基本分類を追加する。`retention_ref` が保持期間カタログに存在すること、`broader` に循環がないことを検査する                                                                                | スキーマのテスト。参照切れ・循環・重複別名を拒否するテスト                                                                             | IAC-00          |
| IAC-02 | `information-asset-types.json` の各 `asset_type` に `information_class` を持たせる。既存 4 種の ID と挙動は変えない                                                                                                                | 既存の IA テスト（132 件）が通る。分類のない `asset_type` を拒否するテスト                                                             | IAC-01          |
| IAC-03 | location に `information_classes`・`asset_ref`・`importance` を任意で足し、組織台帳に `inventory[]`（2.3）と `classes[]` を足す                                                                                                    | 棚卸しとテナント分類の保存・削除・CAS・dry-run のテスト。既存 catalog（version 0 と既存所在）と既存 IA テストの互換                    | IAC-01          |
| IAC-04 | 所在に `asset_ref` を加える。`organization_service` は同じテナント・組織の active なサービスであることを facade で確かめる                                                                                                         | 別テナント・存在しないサービスへの参照を拒否するテスト。v3 の `asset` 参照を受け付ける拡張点のテスト                                   | IAC-03、v3 移行 |
| IAC-05 | 取込に `--location-id` / `--information-class` を加え、来歴台帳の行に記録する（2.4）                                                                                                                                               | 存在しない所在・別テナントの所在での取込拒否テスト。参照を持つ行の追記テスト。参照なしの既存経路が変わらないテスト                     | IAC-03          |
| IAC-06 | 棚卸しの一括登録：`pnpm organization information-assets import --file <inventory.json>`。dry-run で差分を示し、`--apply` で CAS 付きで保存する。入力形式はスキーマで定める                                                         | dry-run と apply の差分一致テスト。version 競合時に何も書かないテスト。秘密らしい値（token、password、URL の認証情報）を拒否するテスト | IAC-03          |
| IAC-07 | 横断の照会：`pnpm organization information-assets report`。分類ごとに所在数（接続済み / 棚卸し）・最終観測・棚卸し期限切れ・取込件数・未結合の来歴・最大重要度を出す。ViewerContext で絞る                                         | CQ-1〜5 を固定データで照合するテスト。開示範囲外の所在が件数にも出ないテスト                                                           | IAC-03〜05      |
| IAC-08 | プロジェクトの情報資産台帳（md 雛形）を、IAC-07 の照会結果を差し込む生成物に置き換える。手書きの表をやめる                                                                                                                         | 雛形から生成した md に、そのプロジェクトの所在が並ぶテスト                                                                             | IAC-07          |
| IAC-09 | 1 テナントでのパイロット。手作業の棚卸しを import し、請求書の受信箱を `gmail.history` で登録する（組織所有の Google Workspace binding は所有者が作る）。CQ-1〜5 に台帳だけで答える                                                | パイロットの記録（テナント側の confidential に置く）。CQ の回答と出典                                                                  | IAC-06, 07      |

### 対象外として後に回すもの

- クラウドストレージ（Box / Drive）の collector。棚卸しが揃い、取得の必要が CQ で示されてから別計画にする。
- LLM による分類の自動付与。行うとしても ON-04 と同じく候補として扱い、承認で確定させる。

---

### 実装状況（2026-12-03）

| ID             | 状態        | 実装と証拠                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IAC-00         | partial     | 概念レジストリ `information-class` と用語集。ADR は運用で分類が安定してから起こす                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| IAC-01         | implemented | `knowledge/product/orchestration/information-classes.json`（19 分類。パイロットで課題管理の課題を表す `work.ticket` と、検索語の別名を足した）と `information-classes.schema.json`、`libs/core/information-assets/information-classes.ts`（階層・循環・別名衝突・テナント分類の継承）。`information-classes.test.ts`                                                                                                                                                                                                                                                                                                                                                    |
| IAC-02         | implemented | `information-asset-types.json` の 4 種に `information_class`。全種が既存の分類を指すことをテストで検査                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| IAC-03         | implemented | catalog schema の `classes[]`・`inventory[]`・location の任意項目。`saveManagedInformationAssetInventory` / `removeManagedInformationAssetInventory` / `saveManagedInformationClass` / `removeManagedInformationClass`。`catalog.integration.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                   |
| IAC-07         | partial     | `reportManagedInformationClasses` と CLI `report`（分類別の接続・棚卸し・未接続・期限切れ・最大重要度、`--class` で細分類込みの絞り込み）。取込件数と未結合の来歴は IAC-05 の後に足す                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| IAC-09         | partial     | 1 テナントの課題管理と Wiki の手作業の棚卸しから、棚卸し 74 件の登録データを作り、検査と分類別レポートを通した（登録データとパイロットの記録はテナント側の confidential に置く）。棚卸しは 4 つの Asset（課題管理 2、Wiki、クラウドストレージ）に `asset_ref` で結んだ。台帳への本登録と受信箱の接続はこの変更が取り込まれた後に行う。`save-inventory` は配列をまとめて登録できる                                                                                                                                                                                                                                                                                       |
| IAC-04         | partial     | `buildInformationAssetHoldingReport` と CLI `report --by asset [--asset-id]`。Asset / organization service ごとに、結ばれた場所の分類・最大重要度・個人データの有無・取込禁止分類の有無を返す。organization service の存在検査は未実装                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| IAC-10         | partial     | reasoning backend の接続ツール（hosted tool）で探す・確かめる・取る（backend の `listHostedTools` / `invokeHostedTool`、claude CLI 実装 `claude-cli-hosted-tools.ts`、方針 `hosted-tool-policy.json`、`hosted-tool-capture.ts`、`class-extract.ts`、CLI `hosted-tools` / `probe-access` / `extract`）。1 テナントで、探す（Slack・Box の 59 ツール中、読み取り可 4、約 $0.08）、確かめる（2 経路とも `ok`）、取る（障害 1 週間で 2 件、約 $0.02）を failover 連鎖経由で確認。cursor-agent の接続（`cursor-cli-hosted-tools.ts`）も同じ口で実装し、探す（モデルなし）・確かめる・取る・書込みとシェルの拒否を実機で確認。定時実行と collector・coverage への統合は未実装 |
| IAC-05, 06, 08 | planned     | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

独立レビュー（2026-12-03）の指摘のうち、プロジェクトをまたぐ link と Asset 参照、保存時の検査範囲、レポートの集計、認証情報の形の不足は修正した。次は残課題として扱う。

- 取込禁止の判定は保存時だけ。製品分類を後から `ingest: forbidden` に変えた場合、既存の接続済み所在は collector が止めない。collector 側で分類を見て止める（IAC-03 の追補）。
- 製品分類の更新で、テナント分類と別名・ID が衝突すると、そのテナントの `classes` / `report` が失敗する。製品分類の変更時に全テナントの台帳と照合する検査を足す。
- 「障害」は `incident.record`（障害・インシデントの報告）、「不具合票」は `work.ticket`（課題管理の不具合の票）に分けた。短い別名はテナント分類の別名とぶつかりやすい。上の衝突検査で扱う。
- `asset_ref.kind: organization_service` は形式だけを検査している。存在の検査は IAC-04 の残りとして行う。
- claude.ai の接続経由の読み取りは運用者のログインで動く。定時の無人実行に使うかは、契約種別と利用規約を管理者と確認してから決める。長期の本番では各サービスの API トークンで直接読む方式も比較する。
- 共有リンクの URL は形では見分けられない。runbook でフォルダ ID を書くよう案内している。

#### IAC-10 の設計：接続ツール（hosted tool）

Kyberion の service binding がない場所でも、reasoning backend が自分のログインで接続（MCP）を持つことがある（claude.ai の Box・Slack など）。これを backend の任意の能力「接続ツール」として扱い、`claude -p` を直接呼ぶ形にはしない。

1. 探す：`ReasoningBackend.listHostedTools({ servers })` が届くツールを返す（`identity` は `operator` か `tenant_bound`）。方針と照らし、読み取りに使えるツールとそれ以外に分ける。
2. 確かめる：登録した経路を方針の `probe_overrides`（1 件だけ読む）で呼び、`access.last_probe` に `ok` / `empty` / `failed`、件数、ハッシュを残す。失敗しても例外にせず、結果として残す。
3. 取る：`ReasoningBackend.invokeHostedTool({ tool, args })` が、登録どおりの 1 回の呼び出しの生の結果を返す。Kyberion 側で記録形式（`message` / `file_entry` / `record`）にそろえる。

- 方針（呼べるツール、記録形式、抽出方法、確かめるときの引数）はデータ `knowledge/product/governance/hosted-tool-policy.json` に置き、コードの許可一覧はやめた。書込み系は載せない。
- backend ごとの実装は provider 層に置く。claude CLI は ToolSearch の `+<サーバー>` 検索で探し、1 つのツールだけ許可したヘッドレス実行で呼ぶ。ほかの backend（codex、gemini など）は、接続の仕組みが分かったときに同じ口を実装する。
- failover の連鎖では、接続ツールを持つ最初の候補が応答し、別の候補へは切り替えない（接続はその backend のログインに結びつくため）。role 振り分けは既定の backend の接続ツールを出す。
- テナントに束縛した起動は運用者の MCP を読まないので、一覧は空、呼び出しは拒否する。
- 経路の名前は `claude_connector` から `hosted_tool` に変えた（評価版の登録データは書き換え済み）。
- read と write で厳しさを分ける（2026-12-03 に決定）。write は必ず止める。read は、プロバイダが「許可したもの以外を拒否」できる場合（claude）だけ止め、できない場合（cursor-agent）は余計な read を許容する。全 read を列挙して止める作りは費用に見合わないため採らない。判別はツール名の動詞（方針の `effect_patterns`）で行い、判別できないものは write として扱う。
- cursor-agent は何も設定しないと書込みツールを確認なしで実行した（本人宛ての DM で確認）。プロジェクトの `.cursor/cli.json` の deny は cursor 本体が止める（`permissionDenied`）が、ワイルドカードの deny が allow に勝つ。そこで呼ぶ直前に一覧を取り直し、write と unknown、ほかのサーバー、シェル、ファイル書込みを deny に並べる。cursor は接続のログインを作業フォルダのパスごとに持つため、専用フォルダで一度ログインする。

CLI は `pnpm organization information-assets classes / report / save-inventory / remove-inventory / save-class / remove-class`。手順は [runbook](../../../knowledge/product/governance/information-assets-runbook.md#分類と棚卸しを登録する)。

## 4. Competency Question（受け入れ基準）

| ID   | 問い                                                                                  | 台帳だけで答えるのに必要な施策 |
| ---- | ------------------------------------------------------------------------------------- | ------------------------------ |
| CQ-1 | 請求書はどこに届き、どこに保管され、自動取得されているか                              | IAC-01, 03, 07                 |
| CQ-2 | 重要度 4 の分類を持つ所在のうち、自動取得もなく、棚卸しの期限も切れているものはどれか | IAC-03, 07                     |
| CQ-3 | この取込済みの議事録は、どの所在の、どの版から来たか                                  | IAC-05                         |
| CQ-4 | サービス X が持つ情報の分類と、その最大重要度は何か（事象・脆弱性のリスク判定の入力） | IAC-04, 07                     |
| CQ-5 | 接続されていない所在の一覧と、それぞれの棚卸し日                                      | IAC-03, 07                     |

---

## 5. 段階

| 段階 | 内容                                             | 次へ進む判断                                                                    |
| ---- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| P1   | IAC-00〜03（概念・分類・棚卸し）                 | 基本分類の一覧を所有者が承認（Q-03）。既存 IA テストが全件通る                  |
| P2   | IAC-04〜07（Asset 参照・来歴参照・import・照会） | CQ-1〜5 が固定データで通る                                                      |
| P3   | IAC-08〜09（プロジェクト台帳の生成・パイロット） | パイロットで CQ-1〜5 に実データで答えられる。運用者が台帳を使い続ける判断をする |

---

## 6. 非目標

- 新しい汎用の資産ストアを作らない。分類カタログ以外は既存の所在台帳・来歴台帳・Asset に項目を足す。
- tier・スコープ・権限の意味を変えない。重要度をアクセス制御に使わない。
- 所在の登録や collector の観測から自動で取り込まない（runbook の規則を維持する）。
- 会社の情報資産管理台帳（ISMS 等）を置き換えない。必要なら IAC-07 の照会結果を出力して渡す。
- テナント固有の分類を製品側に書かない。

---

## 7. リスクと対策

| リスク                                         | 対策                                                                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| 分類の議論が長引き、実装が進まない             | 基本分類は 20 個以内、CQ で必要性を示せるものだけにする。細分類はテナントの ontology に任せる                              |
| 重要度がアクセス制御の根拠と誤解される         | スキーマと用語集に「リスク判定の入力であって認可ではない」と明記し、認可の判定関数が重要度を読まないことをテストで固定する |
| 棚卸しが古くなり、台帳が信用されなくなる       | `reviewed_at` と `review_interval_seconds` を必須にし、IAC-07 で期限切れを表示する。期限切れを「現行」と表示しない         |
| v3 の Asset ストアが遅れる                     | `asset_ref.kind` に `organization_service` を暫定で使い、`asset` への置換を移行手順に含める                                |
| `container` に秘密や個人情報が入る             | import と save で秘密らしい値を拒否する。`container.ref` は ID とクエリ条件に限る                                          |
| `asset_type` と `information_class` の取り違え | 概念レジストリの `not_to_confuse_with` で区別し、CLI の表示でも「業務の種類」「情報の分類」と別の語で出す                  |

---

## 8. 未決事項（人が決める）

| ID   | 問い                                                                           | 既定の案                                                                               |
| ---- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Q-01 | 重要度の段階を 4 段階にするか、会社の情報資産管理台帳の段階に合わせるか        | 製品は 1〜4。テナントの段階との対応表をテナント側に置く                                |
| Q-02 | 所在の重要度を上書きできるのは誰か                                             | 組織の所有者。リスク管理の担当ロールを `pnpm organization role` で追加できるようにする |
| Q-03 | 製品共通の基本分類の一覧                                                       | 2.2 の候補から CQ-1〜5 に必要なものを選び、所有者が承認する                            |
| Q-04 | 分類の保持期間と、保存先ごとの保持期間カタログが食い違ったらどちらを優先するか | 保持期間カタログを正本とし、分類は参照だけを持つ。食い違いは IAC-07 で警告する         |
| Q-05 | 会社の台帳へ渡す出力形式                                                       | まず JSON と CSV。xlsx はアクチュエータの既存機能で後から足す                          |
