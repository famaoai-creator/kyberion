---
title: 情報資産の所在・観測・作業化の接続
tags: [information-assets, intake, organization, collectors, governance]
last_updated: 2026-12-03
---

# 情報資産の所在・観測・作業化の接続

情報資産台帳は「何がどこから取得できるか」を組織のスコープで定義する。collector は取得・観測を担当し、intake recipe は観測を既存の Dot proposal / WorkItem に接続する。外部への変更は既存 service actuator の承認と実行の境界を通る。

```mermaid
flowchart LR
  Definition[論理資産の型] --> Location[組織別の所在台帳]
  Binding[既存 service binding] --> Location
  Location --> Collector[読み取り collector]
  Collector --> Observation[保存済み観測と coverage]
  Observation --> Intake[既存 event intake]
  Intake --> Dot[Dot の権限・予算・proposal gate]
  Dot --> Work[既存 WorkItem と実行 claim]
  Work --> Actuator[service actuator / artifact store]
  Actuator --> Proof[成果物 hash / 外部 readback]
```

## 正本と責務

| 対象                            | 正本                                                                                | 含めるもの                                                                                                                     |
| ------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 論理資産型                      | `knowledge/product/orchestration/information-asset-types.json`                      | 型名、alias、説明、既定の鮮度                                                                                                  |
| 情報の分類（Information Class） | `knowledge/product/orchestration/information-classes.json` と組織台帳の `classes[]` | 分類 ID、alias、上位分類、既定の重要度、tier の上限、個人データの有無、取込可否。論理資産型は `information_class` で分類を指す |
| 棚卸しした所在                  | 組織台帳の `inventory[]`                                                            | 接続のない所在：分類、入れ物（container）、所有 Asset、重要度、確認日と確認間隔、接続済み所在への link                         |
| 所在                            | `organizationStateDir(...)/information-assets.json`                                 | tenant / organization / optional project、binding_id、service / collector、selectors、正本指定、鮮度、version                  |
| 接続権限と秘密                  | 既存 service binding / secret store                                                 | owner、allowed_actions、approval_policy、secret_refs                                                                           |
| 取得状態                        | tenant と組織・project を持つ既存 Dot runtime partition                             | cursor、pending page、受理済み観測、coverage                                                                                   |
| 作業                            | 既存 WorkItem / Dot action ledger                                                   | 型付き context、観測への参照、recipe version、claim、実行結果                                                                  |
| 明示的な knowledge 取り込み     | 既存 ingest asset ledger                                                            | source / source_version / version / asset provenance                                                                           |

所在は接続の参照を持つ。binding の秘密、承認状態、トークンを台帳に複製しない。`owner_kind: organization` の binding の `owner_ref` は **tenant slug** であり organization_id ではない。組織への所属は、所有者の認可を通した所在登録で確立する。

## 分類と棚卸し

所在台帳は「どこから取れるか」に加えて「それは何か」を持つ。分類は製品の基本分類をデータファイルで定義し、テナントは組織台帳の `classes[]` に `broader` 付きで細分類を足す。テナント分類は上位分類の未指定項目を引き継ぎ、個人データの有無と取込可否は厳しくする方向にだけ変えられる。重要度（1〜4）はリスク判定と優先度の入力であり、認可には使わない。

接続（binding / collector）のない所在は `inventory[]` に登録する。collector と dots intake は `locations[]` だけを読むため、棚卸しの登録は取得経路に影響しない。棚卸しは `reviewed_at` と `review_interval_seconds` を必須とし、期限を過ぎたものは report で期限切れとして示す。後から collector で取れるようになったら `location_id` で接続済みの所在に結ぶ。`container` は場所の ID と検索条件だけを書き、認証情報らしい値（URL の userinfo、token 系のクエリ、鍵の形）は保存時に拒否する。取込禁止の分類（例: `credential.secret`）は棚卸しにだけ登録でき、接続済みの所在には付けられない。

`pnpm organization information-assets report` は分類ごとに接続済みの所在・棚卸し・未接続・確認期限切れ・最大重要度を返す。`--class` は指定した分類とその細分類に絞る。

## 認可と整合性

管理 API は既存の組織所有者の認可を再利用し、organization と project の grant を確認する。mutation は既存管理 lock の取得後に会員・tenant の状態を再確認し、組織・project の現在の親子関係と active 状態を読み直す。catalog 全体の `expectedVersion` による CAS が古い編集の上書きを防ぐ。所在自身の version は更新ごとに増える。

読み取りは現在の実行 tenant / organization と一致するスコープを要求する。project に束縛された実行は組織全体へ拡張できない。project 選択時は、その project の所在だけを先に残し、その後で alias 解決、件数、binding 接続確認、coverage 取得を行う。surface の viewer はサーバーで解決済みの権限から実行スコープを作り、クライアント指定はその範囲を狭めるためだけに使う。

取得直前には所在を再読込し、binding の tenant owner・service・project・action・policy を確認する。collector は返された登録内容が取得開始時の所在と同じことを照合する。preset の operation に `kind: capture` と `risk: read` が明示されていることも必須である。外部書込み用の既存 `authorizeTenantServiceAction` の active mission 要件は変更しない。

台帳は JSON schema 検証を通し、壊れたファイル、重複 ID、異なる tenant / organization の所在、symlink、非 regular file を空台帳として扱わず拒否する。ファイル I/O は secure-io と exact resource capability を使う。

### 統合 authorization registry との対応

境界は `subjectAuthorization` から code 正本の宣言を解決する。`information-asset:catalog:read`、`information-asset:coverage:read`、`chronos.information-assets.read` は local_only / free、`information-asset:catalog:write` は internal_decision / internal admission に対応する。ここで free は追加の効果 admission が不要という分類であり、所有者・viewer・tenant / organization / project・exact resource scope の検証は引き続き必須になる。書込みの internal admission は管理 facade の所有者認可と lock 内の再確認で成立する。

宣言が未登録、別 source、異なる効果、または承認・binding など現在の境界が満たせない authority に変わった場合は、従来の role 判定だけで継続せず拒否する。coverage の role 許可も registry の宣言を先に確認し、その後で exact checkpoint の detail を検証する。宣言は既存の Cedar 互換 serialization に含まれる。ここで別の Cedar evaluator や別の権限ストアを追加しない。

## 利用可能性と観測の違い

resolver の `available` は所在が enabled で、参照する binding の存在・所有者・service・project が整合していることを示す。外部ネットワークの疎通やデータの最新性の証明には使わない。`current` はそれに加えて coverage が complete で鮮度内の場合だけ true になる。`freshness` と `readiness` は未観測、古い観測、partial / failed / full_sync_required、無効化、binding 不整合を区別する。

`authoritative` は情報源の優先順位であり、取得権限の付与や観測の完全性ではない。正本指定の所在を先に安定順で返し、複数候補も残す。alias が複数の論理型に一致すると ambiguous にする。データソースを発見しただけで knowledge への取り込みを発生させない。既存 ingest ledger の projection は、実際に登録済みの source / version と `assetProvenanceRef` を参照する。

## 拡張点と現状の範囲

論理型は `customer.request`、`code.review_request`、`workflow.approval_request`、`calendar.meeting`。collector は `gmail.history`、`gmail.followups`、`google_calendar.events`、`github.review_requests`、`jira.issues`、`jira.approvals` を typed provider として登録する。collector を追加するときは provider 契約・read preset・ページング・イベント同一性・coverage を実装し、台帳データだけで任意コードをロードしない。

recipe は `information-intake-recipes.json` に version 付きで宣言する。観測の subject / change と recipe version に由来する work key により再観測と再実行を関連付ける。取得自体は completion を意味しない。成果物は実体を読み戻して hash を確認し、外部変更は readback によって確認する。承認待ち、相手待ち、結果不明、再確認待ちを完了へ丸めない。

現行管理 facade は confidential の組織所有接続を対象とする。personal の所在は person owner の認可モデルを追加するまで登録を拒否する。新しい所在 version は collector checkpoint の同一性を変えるため、古い checkpoint を黙って再利用しない。実環境での接続設定、provider の API 権限、既存承認・実行 claim は別途必要で、台帳登録から権限を推定しない。

取得 transport は登録済み binding の auth_mode・target・secret_refs を使い、個人/global connection の暗黙 fallback を利用しない。認証付き取得には tenant に束縛された既存 credential broker の実行 binding が必要になる。対応外の secret reference や未束縛の session は取得を保留する。台帳の `available` はこの broker の準備完了まで証明するものではない。

## Commitment Loop（約束の射影）

メール・カレンダーの取り込みを「誰が・何を・いつまでに」へ落とす読み取り側の射影。新しい作業ストアは作らない。正本は完了済み WorkItem の `information_asset_outcome` と、その hash 付き成果物である。

```
google_calendar.events / gmail.history  →  Observation
  → recipe（calendar.meeting_prep / calendar.meeting_followup / email.action_extraction …）
  → 成果物 JSON（matter・source は provider 事実から決定的に付与、本文の要約と actions は model）
  → projectCommitments（読み戻し + hash 照合）→ 朝のダイジェスト
```

- **カレンダー collector**: `calendar_events_list` の読み取りだけを使い、現在時刻を中心とした窓（既定 前後 24 時間、selector `prep_lead_seconds` / `followup_window_seconds` は 300 秒〜7 日）を毎回スナップショットする。開始前の会議は `meeting.upcoming`、終了後は `meeting.ended` として観測する。change_id は phase と「会議の中身」（日時・タイトル・説明・場所・本人以外の参加者の集合）の hash で、provider の etag は使わない。日時や議題の変更は再観測されるが、出欠の返答だけの変更では準備をやり直さない。ページ途中で止まった取得は、開始時の時間窓を cursor に保存して同じ窓で再開する（窓のない page token は捨てて最初から取り直す）。キャンセル・本人辞退・終日・`focusTime` / `outOfOffice` / `workingLocation`、本人以外の参加者がいない予定は会議として扱わない。
- **matter（案件）**: Gmail は threadId、会議は calendar と繰り返し系列（`recurring_event_id`、なければ event id）でまとめる。成果物の `matter` / `source` は観測データから計算し、model の出力から決めない。別ソース間の結合は、返信・転送の接頭辞を除いて正規化したタイトルが完全一致する場合だけ行う（推論による結合はしない）。
- **約束の状態**: action の owner が `--self` で渡した本人の識別子に一致すれば自分の約束（期限超過なら `overdue`、それ以外は `open`）、他者なら `waiting`、不明なら `unassigned`。同じ matter で同じ正規化タイトルの action は、最新の観測を採用して 1 件にまとめる。会議前の準備項目は会議に付けて表示し、約束には数えない。
- **境界**: ダイジェストは返信下書きを「未送信」として示すだけで、送信・予定登録・依頼は既存の承認付き service actuator 経路（`email.overdue_reply` などの external_readback recipe）を通す。読み戻せない・hash が一致しない・形式が不正な成果物は捨てずに「Not shown」として表示する。
- **既知の制限**: personal tier の所在（本人所有の受信箱・カレンダー）は所有者認可モデルが未実装のため、引き続き登録を拒否する。owner の本人判定は呼び出し側が渡す識別子との一致だけで、組織の member 台帳とはまだ結合しない。準備済みの会議がその後キャンセル・辞退されても取り消しの観測は出ないため、開始時刻を過ぎるまでダイジェストに残る。正規化タイトルの完全一致による結合は「定例」のような汎用タイトルを過剰に結合しうる。繰り返し会議の各回は同じ matter に入り、同名の action は最新の回に集約される。ダイジェストの日時は UTC の ISO 表記。約束の完了状態はまだ持たず、新しい観測で上書きされるまで残る。

運用手順は [情報資産運用 runbook](../governance/information-assets-runbook.md) を参照する。
