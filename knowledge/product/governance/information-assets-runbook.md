---
title: 情報資産の所在登録・取得・完了確認の運用
tags: [information-assets, runbook, intake, collectors, organization]
last_updated: 2026-12-03
---

# 情報資産の所在登録・取得・完了確認の運用

この手順は既存の tenant、active organization、必要なら active project、組織所有の service binding が設定済みであることを前提にする。情報資産機能は binding や外部権限を自動作成しない。構造と境界は [architecture](../architecture/information-assets.md) を参照する。

## Viewer への開示を変更するとき

Viewer の person IDs と tenant allowlist は認証済み server context からだけ取得する。request の tenant / organization / project は表示の絞り込みに使い、person identity や権限の追加に使わない。custody の admission が通っても tier と operation permission の検証を省略しない。明示された所有者や audience が不正なら system scope に読み替えず拒否する。

本人への表示と同じ tenant の他メンバーへの表示は区別する。他メンバーの graph node を許可した場合も、viewer の範囲外の tenant 所属・役割は返さない。owner / audience の制約は shell と MCP の両 reader で検証する。

reader で許可したレコードを queue card に変換するときも owner / audience を保持する。helper 単体だけでなく、実 reader の結果を queue builder に渡し、tenant を持つ本人の owner-only card と audience の共有 card が残り、他人や明示 tenant 選択では除外されることを確認する。

governed record の `nhi_id` と memory record の `owner_nhi` は、開示時には同じ person binding の別名として扱う。両方あれば同じ非空の literal ID が必要であり、空白除去、先勝ち、role からの本人推測は行わない。本人が複数 tenant に属していても tenantless の本人レコードは表示できるが、関連 mission の tenant を後付けして他人へ開示してはならない。

変更時は surface authorization / workspace graph / needs-you sources と Concierge の discussion・memory・distill scope テストを実行する。public-only viewer、permission がない viewer、本人、同じ tenant の他人、未知の principal、および明示 tenant 選択で owner/system レコードが除外されるケースを含める。

## 所在を登録する

1. 組織所有者として tenant / organization / project を選ぶ。project は同じ tenant と organization の active record であることを確認する。
2. 接続の `owner_kind` が organization、`owner_ref` が tenant slug、`service_id` が対象 service と一致することを確認する。project 所在は同じ project に紐づく binding を使う。秘密と承認状態は binding 側で管理する。
3. 現在の catalog version を取得する。

```sh
pnpm organization information-assets list --tenant acme --organization-id support
pnpm organization information-assets resolve --tenant acme --organization-id support --asset-type customer.request
```

所在 JSON は `information-asset-catalog.schema.json` の location 契約に従う。たとえば Gmail history の collector_id は `gmail.history`、service_id は `google-workspace`。scope はコマンドで選んだ scope と一致させる。`selectors` は取得条件だけを記述し、認証情報を書かない。

```json
{
  "location_id": "support-mail",
  "asset_type": "customer.request",
  "scope": { "tenant_slug": "acme", "organization_id": "support" },
  "binding_id": "support-google-workspace",
  "service_id": "google-workspace",
  "collector_id": "gmail.history",
  "selectors": { "query": "is:unread" },
  "tier": "confidential",
  "authoritative": true,
  "freshness_seconds": 3600,
  "enabled": true,
  "version": 1,
  "updated_at": "2026-11-02T00:00:00Z"
}
```

最初に dry-run の結果を確認し、適用時には読み取った catalog version を使う。保存時の location version と updated_at は facade が採番する。

```sh
pnpm organization information-assets save --tenant acme --organization-id support --file active/shared/tmp/support-mail.json --expected-version 0
pnpm organization information-assets save --tenant acme --organization-id support --file active/shared/tmp/support-mail.json --expected-version 0 --apply
```

version conflict は新しい list を読み、他の編集と意図を比較してから再適用する。catalog ファイルを手で編集しない。削除も `remove --location-id <id> --expected-version <version> --apply` を使う。

## 分類と棚卸しを登録する

分類の一覧（製品の基本分類とテナント分類）を確認する。

```sh
pnpm organization information-assets classes --tenant acme --organization-id support
```

製品の分類で足りないときは、テナント分類を `broader` 付きで足す。製品の分類 ID を上書きしない。

```json
{
  "class_id": "acme.vendor-invoice",
  "title": "仕入先からの請求書",
  "aliases": ["仕入請求書"],
  "broader": "finance.invoice"
}
```

```sh
pnpm organization information-assets save-class --tenant acme --organization-id support --file active/shared/tmp/class.json --expected-version 3
pnpm organization information-assets save-class --tenant acme --organization-id support --file active/shared/tmp/class.json --expected-version 3 --apply
```

接続のない所在（手作業の棚卸しで分かったフォルダ、Wiki スペース、課題管理のプロジェクトなど）は棚卸しとして登録する。`container.ref` には場所の ID や検索条件だけを書き、URL にトークンや認証情報を含めない。共有リンク（Box の `/s/...`、Drive の「リンクを知っている全員」など）はリンク自体がアクセス権になり、形では見分けられない。フォルダ ID を書き、共有リンクは書かない。`asset_ref` は組織台帳の Asset（`kind: asset`）か、組織のサービス（`kind: organization_service`）を指す。

```json
{
  "inventory_id": "design-root",
  "scope": { "tenant_slug": "acme", "organization_id": "support" },
  "title": "設計書の共有フォルダ",
  "information_classes": ["design.spec"],
  "container": { "kind": "storage_folder", "provider": "box", "ref": "123456789" },
  "asset_ref": { "kind": "organization_service", "id": "customer-app" },
  "importance": 3,
  "tier": "confidential",
  "authoritative": true,
  "reviewed_at": "2026-12-01T00:00:00Z",
  "review_interval_seconds": 7776000,
  "enabled": true
}
```

```sh
pnpm organization information-assets save-inventory --tenant acme --organization-id support --file active/shared/tmp/design-root.json --expected-version 4
pnpm organization information-assets save-inventory --tenant acme --organization-id support --file active/shared/tmp/design-root.json --expected-version 4 --apply
pnpm organization information-assets remove-inventory --tenant acme --organization-id support --inventory-id design-root --expected-version 5 --apply
```

`--file` には棚卸し1件のオブジェクトか、複数件の配列を渡せる。配列は1つの台帳 version でまとめて保存し、1件でも検査に通らなければ何も書かない。既存の一覧（Jira のプロジェクト一覧や Wiki のスペース一覧）から配列を作って一度に登録するときに使う。

持ち主を示すには、先に `save-asset` で Asset（例: 課題管理や Wiki のサービス）を登録し、棚卸しと所在の `asset_ref` に `{ "kind": "asset", "id": "<asset_id>" }` を入れる。`report --by asset` で Asset ごとの分類と最大重要度を見られる。

reasoning backend の接続ツール（claude.ai の Box、Slack など）で読める場所は、棚卸しに `access` を書く。まず backend が届くツールと、方針（`knowledge/product/governance/hosted-tool-policy.json`）で読み取りに使えるツールを確かめる。

```sh
pnpm organization information-assets hosted-tools --tenant acme --organization-id support --server Slack --server Box
```

`tool` は `allowed_read` のものだけを使い、`args` は期間を `{{window_start_epoch}}` / `{{window_end_epoch}}` / `{{window_start_iso}}` / `{{window_end_iso}}` で書く。使いたいツールが `not_listed` なら、読み取り専用であることを確かめてから方針に足す（記録形式と `probe_overrides` も書く）。

```json
"access": {
  "route": "hosted_tool",
  "tool": "mcp__claude_ai_Slack__slack_read_channel",
  "args": { "channel_id": "C0123456789", "oldest": "{{window_start_epoch}}", "latest": "{{window_end_epoch}}", "limit": 100, "response_format": "concise" }
}
```

登録の前後に、経路が実際に読めるかを 1 件だけ読んで確かめる。`--file` は登録前の配列を試す。登録済みの経路は `--apply` で結果を `access.last_probe` に保存する。

```sh
pnpm organization information-assets probe-access --tenant acme --organization-id support --file active/shared/tmp/inventory.json
pnpm organization information-assets probe-access --tenant acme --organization-id support --expected-version 6 --apply
pnpm organization information-assets extract --tenant acme --organization-id support --class 障害 --since 2026-11-26T00:00:00+09:00 --until 2026-12-03T00:00:00+09:00
```

cursor-agent の接続（`~/.cursor/mcp.json`）も使える。ツール名は `mcp__cursor_<サーバー>__<ツール>`（例: `mcp__cursor_slack__slack_read_channel`）。最初に専用フォルダで一度ログインする。

```sh
cd active/shared/runtime/system/cursor-hosted-tools && cursor-agent mcp login slack && cursor-agent mcp list   # slack: ready になること
```

Codex CLI では、運用者の Codex プロファイルに設定済みの MCP を使う。名前は `mcp__codex_<サーバー>__<ツール>`（例: `mcp__codex_slack__slack_read_channel`）。`codex mcp list` で接続を確認し、OAuth が必要なサーバーは `codex mcp login <サーバー>` で認証する。App Server の MCP 直接呼び出しを備えた CLI が必要（0.153.4 と 0.173.0 で確認）。

```sh
KYBERION_REASONING_BACKEND=codex-cli pnpm organization information-assets hosted-tools --tenant acme --organization-id support --server slack
```

一覧の `unavailable` にサーバー名と `authentication required` が出たら、その Codex プロファイルでログインして再実行する。`tool discovery failed` の場合は `codex mcp list` で設定を確認する。

登録済みの読み取りツールは、同じ backend で `probe-access` と `extract` に使える。Codex は検索と読み取りのどちらでもモデルを呼ばない。接続先のサービス側の利用制限は適用される。

`hosted-tools` の `effect` 列は名前からの判別（read / write / unknown）。cursor では呼ぶたびに write と unknown を deny にする。読み取りに使いたいツールが unknown なら、方針の `effect_patterns` に動詞を足すか、方針の `tools` に載せる前に名前を確かめる。

`hosted-tools`・`probe-access`・`extract` は運用者のターミナルで実行し、対象のツールを持つ backend と運用者ログインを選ぶ。claude（haiku）は探すのが 1 回約 $0.02〜0.08、確かめる・取るのが 1 か所あたり約 $0.01〜0.02。cursor は探すのが無料で、確かめる・取るは cursor の既定モデルの料金になる。

接続済みの所在にも `information_classes`・`asset_ref`・`importance` を任意で付けられる。棚卸しの場所を collector で取れるようにしたら、棚卸しの `location_id` に所在 ID を入れて結ぶ。結ばれた所在を削除する前に link を外す。

分類ごとの所在・棚卸しの状況を見る。

```sh
pnpm organization information-assets report --tenant acme --organization-id support
pnpm organization information-assets report --tenant acme --organization-id support --class 請求書 --format json
```

確認期限切れ（⚠️）の棚卸しは、場所がまだ正しいかを確かめ、`reviewed_at` を更新して保存し直す。分類のない接続済みの所在は report の末尾に出る。表の status 列は登録の有効・無効を示す。期限を計算できない棚卸しは `invalid due date` と表示し、確認期限切れに含める。

## 取得を既存 Dot に接続する

Dot charter の scope を所在と一致させ、既存 feed trigger の `collector.location_id` に所在 ID を指定する。feed の service_id と action は provider の宣言に一致させる。intake policy は同じ tenant の source を許可する。Dot の event trigger がその source を受け取り、既存の権限・予算・proposal admission が作業化を判断する。

binding は collector が使う全 read action を `allowed_actions` に含め、それぞれの `approval_policy` を明示的な allowed にする。approval_required や未定義 policy は自動取得を拒否する。外部効果用の承認を取得用に流用しない。transport は認可された同じ binding の engine admission を使う。

認証付きの取得は、対象 tenant に対する既存 credential broker が必要になる。既存 task credential binding があれば利用し、なければ設定済み SecretResolver から selected binding の named reference だけを解決して、一回の取得用 binding を作る。resolver には `scope=<tenant>/service-bindings/<binding_id>` と `operation=information_asset.capture` を渡す。task の実行 claim を新しく捏造せず、取得用認可は catalog と read admission で別に確認する。

| 接続                            | 対応する取得認証                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub / Jira `secret-guard`    | service endpoint の `credential_suffixes` に宣言された field に対応する named reference。例示名を推定せず、実際の endpoint 定義と broker のキーを一致させる                           |
| Google Workspace `secret-guard` | `secret_refs: ["GOOGLE_WORKSPACE_CLI_TOKEN"]`。broker で得た token を、台帳で管理された confidential scratch HOME / config directory とともに gws へ渡す。取得後は scratch を解放する |
| Google Workspace `session`      | 既存 task broker が渡す tenant 用の分離済み gws provider environment が必須。単独実行から個人の gws HOME を取り込まない                                                               |
| `none`                          | refs が空の、認証を必要としない対象のみ。Google Workspace は分離された認証経路が必須                                                                                                  |

対応外の `secret:` URI や任意名の reference は推測して解決しない。broker 不在、未対応 reference、未束縛 session は失敗で止まる。SecretResolver の実装が上記 scope と operation を対象 tenant の認証情報へ解決することを確認してから自動運転する。秘密値を所在 JSON、ログ、観測、作業 metadata に書かない。

```sh
pnpm organization information-assets collect --tenant acme --organization-id support --dot support-intake
pnpm organization information-assets collect --tenant acme --organization-id support --dot support-intake --apply
pnpm organization information-assets work --tenant acme --organization-id support
```

collect の実行を定期化するときは既存 Dot の cadence / event intake を使う。独立したメール daemon や別の作業キューを作らない。外部 API の接続確認は対象 tenant の認可済み binding で行い、他 tenant の認証を試行しない。

## 状態を読み、障害を扱う

| 表示                           | 意味と対応                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| unobserved                     | 未取得。所在登録だけではデータの存在・最新性を証明しない                                                                  |
| available=true / current=false | 取得先は接続可能だが、未観測・古い・不完全な観測のいずれか。coverage と readiness を確認する                              |
| partial                        | ページ予算や途中の受理により全範囲を覆っていない。保存済み cursor / pending page から既存取得経路で継続する               |
| failed                         | 認可・preset・provider 応答・永続化などの失敗。原因を修正してから再実行する                                               |
| full_sync_required             | provider が incremental cursor を失効した。既存状態を証拠として残し、対象範囲を確認して明示的な再同期を計画する           |
| checkpoint identity mismatch   | 所在 version / selectors / binding 等が変化した。古い cursor を新しい条件へ移植しない。変更前の範囲と再取得方針を確認する |
| waiting_approval               | 既存 approval を通す必要がある。承認状態を台帳へ書き込まない                                                              |
| waiting_counterpart            | 相手の応答や期限を待っている。期限・recheck 条件を確認する                                                                |
| unknown_effect / needs_recheck | 外部効果の結果を確認できていない。receipt と外部 readback を先に調べ、同じ変更を無条件で再送しない                        |

symlink、非 regular file、不正 JSON、不正 schema は安全な空データへ置き換えず停止する。対象パス・変更履歴・認可を確認してから owner の管理操作で修復する。tenant / organization / project の mismatch は selector の変更で回避せず、正しい親子関係と実行 scope を確認する。

## カレンダーを取り込み、約束を確認する

Google Calendar の所在は `asset_type: calendar.meeting`、`collector_id: google_calendar.events`、`service_id: google-workspace` で登録する。binding の `allowed_actions` に `calendar_events_list` を含め、approval_policy を allowed にする。selectors の例: `{ "calendar_id": "primary", "prep_lead_seconds": 86400, "followup_window_seconds": 86400 }`。窓は 300 秒〜7 日の範囲外を拒否する。会議は開始前に `calendar.meeting_prep`（準備ブリーフ）、終了後に `calendar.meeting_followup`（アクション抽出）へ流れる。どちらも成果物の hash で完了し、外部への書き込みはしない。

完了済みの取り込み作業から約束とダイジェストを読む:

```sh
pnpm organization information-assets commitments --tenant acme --organization-id support --self me@acme.example
pnpm organization information-assets commitments --tenant acme --organization-id support --self me@acme.example --format json
```

`--self` には自分のメールアドレスや名前を渡す。省略すると、owner が書かれた action はすべて「相手待ち」に分類される。ダイジェストの「Not shown」は、成果物が読めない・hash が一致しない・形式が不正な作業である。成果物を手で直さず、該当 WorkItem の作業を既存経路で再実行する。

## 完了を確認する

メール分類・返信準備・アクション抽出・レビュー準備などの成果物型は、保存先の実体と hash の一致をもってその recipe の完了とする。メール送信や Jira 承認など外部効果を含む作業は、既存 service actuator による承認と実行後に対象の外部状態を読み戻す。準備成果物の作成を、外部送信・承認そのものの完了として報告しない。

既存 ingest ledger は明示的に取り込まれた knowledge の来歴である。所在一覧や collector observation から自動的に ingest せず、必要な場合だけ既存の tenant 指定 ingest ceremony を使う。
