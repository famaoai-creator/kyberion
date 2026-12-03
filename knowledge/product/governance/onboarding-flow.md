---
title: オンボーディング標準フロー — 環境 / Identity / Tenant / Activation / First Work
tags: [governance, onboarding, identity, tenant, organization, activation, first-work]
last_updated: 2026-11-23
kind: governance
scope: repository
authority: standard
phase: [onboarding, alignment, execution]
---

# オンボーディング標準フロー

この文書は、Kyberion を初期化してから最初の仕事を安全に開始するまでの**手順の順序**の正本である。
各コマンドの詳しい説明や環境ごとの注意は [`docs/INITIALIZATION.md`](../../../docs/INITIALIZATION.md)、
最短の first-win は [`docs/QUICKSTART.md`](../../../docs/QUICKSTART.md)、lifecycle phase から参照する
短い runbook は [`phases/onboarding.md`](./phases/onboarding.md) にある。

## 1. 全体像とルート

オンボーディングは 4 つのブロックでできている。A と B は全員が通る。C は用途によって分岐する。

```text
A. 共通土台         前提 → 導入とビルド → first-win → readiness
B. 主体と identity  stance を決める → identity を保存 → baseline を all_clear へ
C. テナント運用     tenant registry → context binding → activation → first-work
D. 完了確認         vital-check → baseline-check
E. 組織の運営       purpose → service / operation → cadence / decision → 定常実行と状態確認
                    → 目標と KR → project → mission / work item → 進捗の計測
```

| ルート                  | 使い方                                      | 通るブロック                                        |
| ----------------------- | ------------------------------------------- | --------------------------------------------------- |
| **1. 個人のみ**         | 自分の作業を自分の identity で任せる        | A → B → D                                           |
| **2. AI 会社**          | AI workforce を主な労働力として会社を始める | A → B → C（`onboard company` で登録と結合） → D → E |
| **3. 既存テナント追加** | 機密境界を持つ顧客・組織の仕事を扱う        | A → B → C（個別コマンドで登録と結合） → D → E       |

ルート 1 は tenant を作らない。tenant に紐づく mission や first-work の apply が必要になった
時点で、ルート 3 の C に進む。ルート 2 と 3 では、activation receipt が `active` になるまで
最初の仕事を実行しない。

### ルート 2（AI 会社）の実行順

ルート 2 の stance（`knowledge/personal/stances/<company-slug>/`）は Step 5 の `onboard company` が作る。そのため
Step 3 の identity は **2 回**保存する: まず個人 profile に（Step 3）、次に company stance に切り替えて
もう一度（Step 5 の直後）。stance を有効にすると profile root が `knowledge/personal/stances/<company-slug>/` に
切り替わり、mission start はそこにある `my-identity.json` / `my-vision.md` / `agent-identity.json`
を要求するためである（無いと `Sovereign profile incomplete` で停止する）。

```text
Step 1〜2 → Step 3（個人 identity） → Step 4 → Step 5（onboard company）
  → stance:switch → onboarding apply（company stance の identity） → Step 7 → Step 8 → Step 9 → Step 10
```

### 操作シェルの前提（全ルート共通）

オンボーディングの governed facade（`stance:create`、`onboarding company`、`onboarding:context`、
`tenant:activation`）は、それぞれ必要な権限（tenant registry を扱う onboarding 権限など）を
自分で持つので、操作者 persona を設定しなくても動く。mission の作成も同様である。
`tenant:activation` は `--tenant-slug` / `--organization-id` の tenant と組織に自分で束縛するので、
`KYBERION_TENANT_SCOPE_REQUIRED=true` のシェルでも `KYBERION_TENANT` を設定せずに `plan` と `probe` が
同じ環境で動く。

persona が要るのは Step 10 の `pnpm organization` の書き込み系だけである。これは組織の運営状態を
変える操作なので、操作者を明示する。`pnpm onboarding apply` は `KYBERION_BASE_ROLE` を `.env.local` に
記録するが、**pnpm script は `.env.local` を読み込まない**ため、組織を運営するシェルでは次を実行する
（tenant を限定したい場合は `MISSION_ROLE=organization_operator` と `KYBERION_TENANT=<tenant>`）。

```bash
export KYBERION_BASE_ROLE=sovereign
```

### 主体の登録と有効化

| 遷移                      | 入口と成立条件                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Member を確保する         | `pnpm onboarding apply` が確認済みの入力を検証し、有効な owner Member を確保する。                                                                                                                                                                                                                                                                                                       |
| Agent Identity を登録する | 同じ apply が責任を持つ Member を NHI に紐づける。新規 NHI は `provisioned` で、個人用 NHI は環境のテナントを暗黙に引き継がない。                                                                                                                                                                                                                                                        |
| NHI を有効化する          | `pnpm kyberion onboarding authority` で対象 NHI の計画をレビューし、人の承認後に適用する。                                                                                                                                                                                                                                                                                               |
| 委任する操作を選ぶ        | Concierge の「設定 → 権限と承認」で、個人または組織の対象範囲を選び、操作・対象・有効期限を確認して申請する。承認後に適用する。読み上げ・音声再生の新しい委任は OS を指定せず、復旧先で利用できる実装を選ぶ。既に OS を指定して承認された委任は、その OS に限られる。CLI では `pnpm kyberion onboarding authority show --scope person --json` で操作と対象フィールドの一覧を確認できる。 |
| テナント利用を有効化する  | 会社・既存テナントの経路では `pnpm tenant:activation` が対象コンテキストとプローブ証跡を検査し、受諾後に有効化する。                                                                                                                                                                                                                                                                     |
| 顧客の選択を確定する      | 顧客案件では `pnpm kyberion customer-decision actor-add` で決裁者を登録する。顧客の選択の確定には、そのアクターの決定権と承認証跡が必要。                                                                                                                                                                                                                                                |

読み上げの実装に優先順位を付ける場合は、委任とは別に Concierge の「設定 → 声と話し方」でエンジンを選んで並べ、優先順位を保存する。CLI では `pnpm kyberion seam select rules set --seam voice-tts-engine --rule-id concierge-local-voice-priority --context operation=speak_local --prefer mlx_audio_qwen3,espeak_ng` のように設定する。`--prefer` は先頭が最優先で、OS・言語・再生などの条件を満たす実装が候補になる。保存した優先順位はインストール全体のバックアップに含まれる。

[主体と責任のデータモデル](../architecture/actor-identity-and-responsibility-model.md#people-and-agents-in-a-customer-decision)
に識別子と代理関係を示す。[有限状態モデル](../../../libs/core/organization/onboarding-identity.model.test.ts)
は、各主体と対象テナントが一つの新規セットアップを対象に、責任を持つ Member、
NHI 有効化の承認、テナント有効化の証跡と受諾、顧客決定の証跡を検査する。
実装の検証は [identity の統合テスト](../../../scripts/onboarding/onboarding_apply.identity.integration.test.ts)、
[テナント有効化テスト](../../../libs/core/organization/tenant-activation.test.ts)、
[決定の確定テスト](../../../libs/core/decision-ledger/promote.test.ts) が担う。
owner が停止中の場合、オンボーディングは失敗し、所属の自動補完や NHI の登録、
実行ロールの永続化には進まない。

個人オンボーディングでは、baseline の L3 と `pnpm onboarding check --json` が、
owner Member とインストール済みプロフィールの NHI 登録を確認する。登録の欠落は、
正本 checkout の個人 stance で
`pnpm onboarding check --repair --identity <reviewed-file> --json` を実行して修復する。
レビュー済み identity と既存プロフィールが整合する場合に本人設定を再適用する。
新規登録された NHI は `provisioned` になり、利用開始には通常の人間承認が必要。
停止・廃止や責任者・テナントの不整合は登録欠落と区別する。

複数主体間の証跡の照合や、中断後の再実行は、この有限状態モデルの探索範囲外。

## 2. 3 つの名前を混同しない

| 名前              | 意味                                                | 正本・用途                                                                                       |
| ----------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `customer_slug`   | いまどの主体として振る舞うかという stance           | `knowledge/personal/stances/{slug}/` と `KYBERION_STANCE`。認可境界ではない                      |
| `tenant_slug`     | 機密性、認可、監査の境界                            | `knowledge/personal/tenants/{slug}.json` の registry profile と `knowledge/confidential/{slug}/` |
| `organization_id` | tenant をどう運営するかという目的・責任・運用モデル | governed organization facade が管理する状態                                                      |

包含順は常に次の一つである。

```text
tenant_slug → organization_id → project_id → mission_id → task_id → session
```

`knowledge/personal/stances/{slug}` はこの chain の一階層ではなく stance overlay である。customer 側にある
tenant JSON は表示・契約上の facet になり得るが、tenant registry の代替にはならない。

## 3. 標準手順

### Step 0: baseline を確認する

LLM CLI のプロンプトから始める場合は [会話経路の手順](../orchestration/prompt-first-onboarding.md)に従う。
依存・baseline の実行成果物がまだない新規 clone は先に Step 1 の共通土台を準備してから
baseline を実行する。実行可能な pipeline の fatal_error や circuit breaker を回避する例外ではない。

セッション開始時は次を実行し、結果の `status` に従う。

```bash
pnpm pipeline --input pipelines/baseline-check.json
# 出力の `[BASELINE] status=<status> failed_layer=<layer>` 行で分岐する。
# 層ごとの詳細 JSON が必要なら: node dist/scripts/run_baseline_check.js
```

| status             | 意味                                                   | 次の行動                                         |
| ------------------ | ------------------------------------------------------ | ------------------------------------------------ |
| `needs_recovery`   | L0〜L2（CLI、依存、ディレクトリとビルド）が欠けている  | suspension point を復元するか、Step 1 をやり直す |
| `needs_onboarding` | L3（アクティブな profile の `my-identity.json`）がない | Step 1 から進める                                |
| `needs_attention`  | L4 以降のどれかが落ちている                            | 失敗層を操作者に示す。初回は Step 4 で解消する   |
| `all_clear`        | すべて通過                                             | alignment で今回の目的を確認する                 |
| `fatal_error`      | pipeline 自体が失敗                                    | pipeline を修復するまで実行しない                |

baseline の判定層は次のとおり。`needs_attention` のときは、どの層が落ちたかで対処が決まる。

| 層  | 見ているもの                                                                                  |
| --- | --------------------------------------------------------------------------------------------- |
| L0  | 必須 CLI                                                                                      |
| L1  | SDK とコア依存                                                                                |
| L2  | ディレクトリとビルド成果物                                                                    |
| L3  | アクティブな profile の identity                                                              |
| L4  | surface 定義と `active-surfaces.json`                                                         |
| L5  | サービス接続の準備状況                                                                        |
| L6  | cowork 連携                                                                                   |
| L7  | 必須の `KYBERION_*` 環境変数                                                                  |
| L8  | storage janitor の最終実行（48 時間以内）                                                     |
| L9  | 所属先がなくなった NHI がないこと                                                             |
| L10 | 有効なスケジュールがあるとき、chronos daemon が動き、各スケジュールが遅延・失敗していないこと |
| L11 | 監査台帳に最近の記録があること                                                                |
| L12 | 常駐運用（バックアップと復元演習、janitor、常駐ユニット、トリガー配送台帳）に問題がないこと   |

### Step 1: 導入とビルド（A）

前提は Node.js `24+`、`pnpm`、`git` である。`env:bootstrap` はビルド済みの `dist/` を実行する
ため、必ず `pnpm build` の後に実行する。

```bash
pnpm install
pnpm build
pnpm env:bootstrap --manifest kyberion-toolchain
pnpm exec playwright install chromium   # 任意。ブラウザ系 first-win を使う場合
pnpm kyberion doctor
pnpm pipeline --input pipelines/verify-session.json
```

`pnpm kyberion doctor` と verify-session の first-win は [QUICKSTART](../../../docs/QUICKSTART.md) が正本である。

### Step 2: readiness を確認する（A）

surface、service、reasoning、doctor の準備状況をまとめて確認する。

```bash
pnpm kyberion setup report --persona first-time-user
```

報告に出た不足を、使う機能の分だけ埋める。

- **reasoning backend**: `pnpm reasoning:setup` で使える backend を確認して選ぶ。選んだ値は
  `.env.local` の `KYBERION_REASONING_BACKEND` に保存される。
- **外部サービス**: `pnpm service:setup` で必要な secret と接続の置き場を確認する。実行直前の
  可否は `pnpm service:preflight -- --service <service-id>` で確かめる。
- **secret の登録**: API key などの値は `pnpm kyberion secret introduce <service-id> <secret-key>` で
  入れる。値は argv では受け付けず、TTY の非表示プロンプトか `active/shared/tmp/` 配下の
  `--from-file` から読む。ローカルで自動承認されない場合は、表示された
  `pnpm kyberion approve <approval-id>` の後に `pnpm kyberion secret apply <approval-id> --from-file <path>`
  で適用する。登録状況は `pnpm kyberion secret status <service-id>` で確認する。GUI では
  concierge の `/settings` →「サービス連携」から同じ二段階の流れで登録できる。接続 JSON や
  `.env` に値を直接書かない。
- **バックアップの passphrase**: 暗号化バックアップ（定期ジョブ `backup-daily` を含む）の鍵は
  `pnpm kyberion secret introduce kyberion-backup PASSPHRASE` で OS の keychain に入れる。
  launchd の agent はログイン中の GUI セッションで動くので、chronos daemon も login keychain を
  読める。plist の `EnvironmentVariables` や `.env` には書かない（`scheduler reconcile` は
  転送可能な変数しか引き継がないので消える）。`vault/` と `knowledge/personal/` はアーカイブに
  入るため、keychain に無くリポジトリ内の保存先にしか無い鍵は `[BACKUP_PASSPHRASE_IN_BACKUP_SCOPE]`
  で拒否される。別マシンでの復元に備えて、同じ値をパスワードマネージャーにもオフラインで控える。
  一時的な上書きは `KYBERION_BACKUP_PASSPHRASE` 環境変数で行う。手順の詳細は
  [DEPLOYMENT §9](../../../docs/operator/DEPLOYMENT.md#9-backup-and-disaster-recovery)。
- **機能ごとの依存**: `pnpm deps:check --actuator <browser|voice|media-generation>`。
  lightpanda などの system tool は `pnpm tool:setup -- --list` で確認し、`--apply` で導入する。

最後に background surface を起動する。

```bash
pnpm surfaces reconcile
```

これで concierge（秘書室、`http://127.0.0.1:3050`）なども起動し、Step 3 の GUI 経路が使えるようになる。

### ブラウザから初めて使う場合の owner 作成

ブラウザからサインインできる owner がまだいない環境では、Step 3 の `/settings` より先に
初回セットアップを完了する。ホストで一回限りのコードを発行し、`/setup/first-run` で owner を作成して
サインインした後、SSO 設定と IdP への紐付けに進む。既に owner がいる環境ではこの手順を飛ばしてよい。
コマンド、画面項目、コードの有効期限は[初回セットアップ運用手順](../../../docs/developer/SURFACE_OIDC_LOGIN_OPERATIONS.ja.md#初回セットアップ画面から設定する)を参照する。

### Step 3: stance を決め、identity を保存する（B）

identity の保存先は stance で決まる。baseline の L3 も同じ場所を見るため、**identity を保存する前に**
stance を決める。

- 自分として使う（ルート 1）: `KYBERION_STANCE` を設定しない。保存先は `knowledge/personal/`。
- 顧客・会社として使う: 先に `pnpm stance:switch <customer-slug>` で stance を切り替える。保存先は
  `knowledge/personal/stances/{customer-slug}/`。ルート 2 の `pnpm onboarding company` はこの overlay を作るので、
  ルート 2 では上の「ルート 2 の実行順」に従い、company stance でもう一度 identity を保存する。

identity は次のどれかで保存する。

```bash
# 対話（TTY あり）
pnpm onboarding

# 非対話。テンプレートを active/shared/tmp/ に複製して編集し、dry-run で検証してから適用する
pnpm onboarding apply --identity knowledge/public/templates/onboarding/identity.example.json --dry-run
pnpm onboarding apply --identity <reviewed-identity-json>

```

TTY の無い環境（エージェント、CI）で `pnpm onboarding` を実行すると exit 2 で停止する。
その場合は上の `onboarding apply` を使う。

GUI では concierge の `/settings` を開く（旧 `/setup` と `/onboarding` はここへリダイレクトされる）。

| セクション     | ここで決めること                                    |
| -------------- | --------------------------------------------------- |
| あなたのこと   | 名前、言語、対話スタイル、vision（identity の保存） |
| 組織とメンバー | メンバーと承認者、責任を持つ agent                  |
| サービス連携   | 外部サービスの接続と secret の登録                  |
| 声と話し方     | 音声と話し方                                        |
| 通知           | 通知の受け取り方                                    |
| 拡張機能       | プラグインの承認                                    |
| 詳細設定       | 管理用の設定                                        |

この段階で作られるのは identity、vision、agent identity、onboarding state と summary、
connection 候補、tenant 候補、tutorial plan、そして operations の選択である。外部サービスへの
書き込みや、最初の mission の実行はまだ行わない。

operations フェーズは自律ループに必要な3点を記録する（wizard では対話、apply では入力 JSON の
`operations` ブロック）。常駐サービスの方針（install は `pending` として記録し、`pnpm kyberion
scheduler reconcile --apply` を operator に案内する — onboarding 自体はユニットを登録しない）、
通知チャンネル（`knowledge/personal/notification-preferences.json` の `default_channel` へ保存）、
有効化する event intake ソース（宣言済みソースのみ。secret 値はここでは採らず
`pnpm kyberion secret introduce event-intake <SECRET_KEY>` の手順を next steps に出す）である。

### Step 4: baseline を all_clear にする（B）

Step 0 の baseline をもう一度実行する。初回は次の層が `needs_attention` になりやすい。

- **L8（janitor）**: baseline-check が storage janitor を自動で投入する。完了後に baseline を
  再実行すれば通る。手動で走らせる場合は次を使う。

  ```bash
  pnpm pipeline --input pipelines/storage-janitor.json --context '{"dry_run":false}'
  ```

- **L10（scheduler）**: 有効なスケジュールが一つもなければ通る。スケジュールを登録したら chronos
  daemon とデーモン監視を常駐させる。`pnpm kyberion scheduler reconcile` で計画を確認し、
  `--apply` でこのチェックアウト専用のユニット（`com.kyberion.<id>.ws-<hash>`）を登録する
  （必須/任意の区別は `resident-services.json`。旧固定名ユニットのうちこのチェックアウトを
  動かすものは移行し、他チェックアウトのユニットには触れない。再実行しても変化しない）。
  onboarding 自体は常駐サービスを登録しない。setup report の「Resident services [pending]」が
  この手順の合図になる。その場で動かすだけなら `pnpm scheduler`。daemon が生きているのに
  heartbeat が古い（err ログに `EPERM` が並ぶ）ときは OS のファイルアクセス権を失っている
  ため、再登録ではなく `pnpm kyberion scheduler restart --apply` で再起動する（プラットフォーム
  抽象化済み: launchd `kickstart` / `systemctl --user restart`。[runbook](./operations-hygiene-runbook.md)）。

  L10 はスケジュールごとにも判定する。予定時刻から 2 時間（interval は 1 周期）を過ぎても
  実行されていない、直近が失敗している、自動停止された、chronos が 1 時間に 4 回以上再起動
  している（crash loop）、直近の tick が失敗した、pipeline がスケジュールを宣言しているのに
  registry が空、のいずれでも落ちる。heartbeat が新しいだけでは通らない。各指摘の `next` に
  次に打つコマンドが出る。

- **L11（監査台帳）**: 監査記録が一つもないか古いと落ちる。Step 3 の identity 保存などの
  governed 操作を行えば記録される。
- **L12（常駐運用）**: バックアップが 36 時間以上ない、`backup-daily` が失敗した、バックアップの
  パスフレーズが env にも OS キーチェーンにもない、復元演習の記録がない・35 日より古い・失敗した、
  janitor が 48 時間動いていない・失敗した、必須の常駐ユニットがない、ユニットが別チェックアウトを
  指している、旧固定名ユニットが残っている、surface と OS ユニットが同じサービスを二重に動かして
  いる、トリガー配送台帳が上限の 8 割を超えた、のいずれかで落ちる（`needs_attention` のみで、
  `needs_recovery` にはならない）。ユニット関係は `pnpm kyberion scheduler reconcile --apply`、
  パスフレーズは `pnpm kyberion secret introduce kyberion-backup PASSPHRASE` で解消する。
  一覧と次のコマンドは `pnpm kyberion doctor` の「Resident ops」行でも確認できる。

**ルート 1（個人のみ）はここで Step 9 の完了確認へ進む。**

### Step 5: tenant registry を登録・検証する（C）

オンボーディング入力に含まれる tenant は候補、または stance 側の facet として扱う。
機密境界の正本登録は governed facade で行う。

```bash
pnpm tenant create <tenant-slug> \
  --display-name "<Tenant name>" \
  --assigned-role owner \
  --apply
pnpm tenant show <tenant-slug> --json
pnpm check -- --only tenant-registry
```

新しい tenant は `isolation_policy`（`strict_isolation: true`、`allow_cross_distillation: false`）付きで
登録される。Step 7 の `memory_policy` チェックはこの値を要求する。

registry が `active` でない tenant、未登録の tenant、tier 名と衝突する tenant は、後続の
binding と activation に進めない。customer stance を切り替えても registry の正本は変わらない。

ルート 2 では、Step 5 と Step 6 を次の governed facade でまとめて行える。dry-run で書き込み範囲を
確認してから、`--dry-run` を外して適用する。

```bash
pnpm onboarding company --help   # 使える --vertical の一覧を表示する
pnpm onboarding company --vertical saas-product-company --slug <company-slug> \
  --name "<会社名>" --owner-id human:<owner> \
  --goal "<最初に達成する顧客成果>" \
  --tenant-slug <tenant-slug> --dry-run
```

適用すると customer overlay、tenant registry、organization state、context binding（Step 6）が
作られる。テナントを指定した場合は、既存の設定を上書きせず会社の `stance.json` も作る。
続けて company stance に切り替え、その stance の identity を保存する。

```bash
export KYBERION_BASE_ROLE=sovereign  # Step 3 で保存した persona をこのシェルに反映
pnpm stance:switch <company-slug> && source active/shared/runtime/stance.env
pnpm onboarding apply --identity <reviewed-identity-json>
```

`knowledge/personal/stances/<company-slug>/onboarding/ai-company-readiness.json` と `first-work-plan.md` を
確認する。consistency check と Step 7 の activation は省略しない。

新規の社内専用会社をローカル CLI から作る場合は、同じコマンドに `--activate-internal` を付けて
作成と初回有効化を一緒に実行できる。会社とテナントの slug は同一、責任者はインストール済みの
有効なローカル owner member を `human:<member-id>` で明示する。既存の会社・テナントは再利用せず、
作成直後に同じスコープの4プローブを走らせる。通過すれば `activation_source: initial_internal_company`
付きの証跡を新規作成する。一つでも通らなければ有効化しない。
外部サービスの接続・送信許可、追加の権限付与、初回業務の実行は行わない。
再有効化・停止・削除はこの経路の対象外であり、既存の承認境界を変えない。

### Step 5.1: 使うモデルと provider への送信許可を決める（C）

`pnpm onboarding llm account --json` はローカルの Codex CLI に実際のプラン識別子と認証種別を問い合わせる。メールアドレスは出力せず、認証の更新や推論リクエストも行わない。プラン名とアカウントのデータ利用設定はそれぞれ確認する。

`--provider claude|agy|grok|devin|cursor` で別の CLI を指定できる。`--provider all --json` は各 CLI の結果を配列で返し、一部の CLI が未認証または取得不可でも他の結果を表示する。Claude、Agy、Devin、Cursor は契約プランを読み取る。Agy は一時ステータスラインへの対応と `jq` が必要。Grok は `grok usage --json` で利用枠を照会する。応答がない場合は一時ディレクトリで CLI の `/usage` を開き、表示されたプラン名と週次利用率を読み取る。CLI がディレクトリの信頼やログインの確認を求める場合は `unavailable` を返す。 Grok の対話確認には、空の専用ディレクトリを Grok で一度信頼済みにし、
`TMPDIR=/path/to/trusted-empty-dir pnpm onboarding llm account --provider grok --json` で指定できる。認証ストアやバックグラウンドサービスにアクセスできない環境では `unavailable` になる場合がある。CLI から取得できたプランをテナントにまとめて登録するには、まず dry-run で対象を確認する。dry-run は CLI を照会し、テナントの申告や承認リクエストへの書き込みを行わない。

```bash
pnpm onboarding llm attest-installed --tenant <slug> --json
pnpm onboarding llm attest-installed --tenant <slug> --provider grok --json
pnpm onboarding llm attest-installed --tenant <slug> --apply --accept --review-token <review_token> --json
```

対象はプラン照会を備える Codex・Claude・Agy・Grok・Devin・Cursor。dry-run の `--provider` で1件に絞れる。CLI の起動・バージョン確認の失敗、プランの取得不可、照会のタイムアウトや出力上限超過を区別し、それぞれの対処を出力する。バージョン確認に成功し、実際にプランを取得できた CLI を、既存のテナント attestation 経路で登録する。データ利用区分は `unknown` と記録し、すでに登録済みの申告は保持する。dry-run の `apply_command` または `review_token` を使って適用する。登録候補だけを再照会し、その結果が変わった場合は、書き込む前に停止し、再度 dry-run を求める。適用はプロバイダー単位で行われ、途中で失敗した場合も成功済みの登録は保持される。確認した候補の結果が同じなら、同じトークンで再実行できる。Grok の対話確認で `TMPDIR` を使う場合は、dry-run と適用を実行するシェルで同じ値を `export` する。
データ利用区分を `none` と申告する場合は通常の `attest` と既存の承認フローを使う。

新しい CLI のアカウント照会を追加するときは、reasoning provider registry で対象の CLI モードに `cli.account_probe: true` を指定し、プロバイダー ID の照会定義を `scripts/onboarding/onboarding_provider_account.ts` に追加する。実行可否の確認には registry のバージョン引数を使い、照会関数はプランなど観測できたフィールドだけを返す。オンボーディングの対象一覧と登録フローに個別の分岐を追加する必要はない。

Codex CLI、Claude Code、その他の外部モデルは、実際に使う認証経路・アカウント・契約のデータ利用条件を確認する。テナントの `llm attest` は既定で書き込まず、同じ対象に対する実行時の権限判定を表示する。`direct` は既存の承認または送信を開かない宣言、`delegated` は一致する有効な Charter、`interactive` は新たな決裁、`blocked` は証拠や前提条件の不足を示す。

`interactive` の対象は Concierge の Settings → Authority で、テナント・操作・送信先・根拠を限定して委任できる。複数の provider をまとめて確認する場合は、各 dry-run が返す `delegation_grant` を一つの Charter 計画の `grants` に入れる。有効な委任がある同一の claim は、申請を再作成せず `--apply --accept` で記録する。個人・システム custody の attest は別の署名フローを使う。

事前確認で適用可能な場合は、入力値を保持した POSIX シェル用の `apply_command` を表示する。個別承認を使う場合は有効な承認 ID を含める。委任で適用できる場合は、過去の個別承認 ID を付けずに更新できる。実行時には権限を再確認する。

一般の操作は、実行前に既存の approval gate で、操作ポリシー・決裁権限・対象に一致する Charter を照合する。リスク評価の根拠や操作の対象を確定できないときは保留し、必要な情報を集める。対象や効果が変わったときは再評価する。契約や認証経路の変更は、同じ表示名の provider であっても attest の根拠を見直す。

Kyberion が使う推論バックエンドとモデル、そして tenant の機密情報をどの provider に送ってよいかを
ここで決める。どちらも dry-run が既定で、`--apply` を付けたときだけ書き込む。

```bash
# 現在の選択と、データ tier ごとに LLM 作業で使える provider を見る
pnpm onboarding llm show --tenant <tenant-slug>

# バックエンド（reasoning-backend-policy.json の allowed_modes）とモデル（model registry）を選ぶ
pnpm onboarding llm select --backend claude-cli --model claude-opus-5-5
pnpm onboarding llm select --backend claude-cli --model claude-opus-5-5 --apply
```

- 選択は operator の LLM selection（`<profile-root>/onboarding/llm-selection.json`。customer stance が
  無ければ `knowledge/personal/onboarding/`）に保存され、route resolver と推論ブートストラップが使う。
  モデルは `claude-opus-5-5` のように省略形でも、`anthropic:claude-opus-5-5` のように registry の id でもよい。
- 実行できないバックエンド（CLI 未導入、API キー未設定）や registry に無いモデルは拒否される。
- 環境変数 `KYBERION_REASONING_BACKEND` は選択より優先される。`.env.local` に別の値が保存されていると、
  それを読み込んだシェルでは選択が効かないため、`--apply` でその行も更新する。シェルで export している
  値は上書きできないので、警告に従って unset する。
- `.env.local` は `KYBERION_REASONING_BACKEND` の 1 行だけを書き換え（変更前後を表示する）、原子的に書き込み、
  既存のファイル権限（例 0600）を保つ。新規作成時は 0600。
- 選択は監査台帳に `onboarding.llm_select` として、実行者付きで記録される。

provider への送信は既定で拒否される。shipped policy では claude / codex / gemini などの
`training_use` が `unknown` のため、confidential・personal の material（mission distill など）は
local-only provider 以外に送られない。契約しているプランが学習に使わないことを確認できたら、
tenant ごとに明示的に attest する。`training_use none` は confidential の送信条件を満たすため、
有効な Charter で委任されているか、同じ claim の個別承認があることを適用時に照合する。

```bash
# 1. 内容を確認する（dry-run）。同じ値をこの後の手順でも使う
pnpm onboarding llm attest --tenant <tenant-slug> --provider claude --training-use none \
  --plan "<契約プラン名>" --basis <規約の URL または契約の参照> --attested-by human:<owner> \
  --valid-for-days 180
# 2. 承認依頼を作る。承認コマンドと記録コマンドが表示される
pnpm onboarding llm attest ...（同じ値） --request-approval
# 3. 人間が承認する（エージェントは代わりに承認しない）
pnpm kyberion approvals --approve <request-id>
# 4. 手順 2 で表示された記録コマンド（全値がクォート済み）をそのまま実行し、人間の受け入れとして記録する
pnpm onboarding llm attest --tenant <tenant-slug> --provider claude --training-use none \
  --plan '<契約プラン名>' --basis '<規約の URL>' --attested-by human:<owner> --valid-for-days 180 \
  --apply --accept --approval-request-id <request-id>
```

- `--provider` は `provider-egress-policy.json`（または managed-install 宣言）で宣言された id だけを
  受け付ける。`--training-use none`
  には `--plan`・`--basis`・`--attested-by` が必須。`--apply` だけでは書き込まず、`--accept` が要る。
- shipped policy にないサードパーティ provider は、policy ファイルを手編集せず `pnpm provider:install`
  で宣言する（installation owner の承認が宣言値に hash で結び付く。宣言できるのは egress class と
  endpoint domain の送出ファクトだけで、`training_use` のような契約クレームはこの attest 経路に残る）。
  設計: [provider-managed-install](../architecture/provider-managed-install.md)。
- 承認依頼は tenant・provider・training_use・plan・basis・attested-by・有効日数に hash で結び付く。
  承認済みで期限内（72 時間）の依頼で、値が完全に一致するときだけ記録される。未承認・却下・値の違う依頼は
  拒否され、同じ承認は 1 回しか使えない。承認は認証済みの人間だけが行え、エージェントの決定は承認ストアが拒否する。
- 既定では、依頼者本人が承認しても通る（1 人の operator で運用する前提）。依頼者と承認者を必ず分けたい場合は
  `approval-policy.json` の `separation_of_duties.enabled` を `true` にする（customer overlay
  `knowledge/personal/stances/<slug>/policy/approval-policy.json` でもよい）。ON にすると、依頼者と同じ identity による承認は
  `[POLICY_VIOLATION] Separation of duties` で拒否・監査され、依頼は pending のまま残る。OFF のときに
  本人が承認した依頼は、ON にした後の手順 4 で拒否される。そのときはメッセージに出る `--request-approval`
  付きのコマンドで新しい依頼を作り（古い承認は再利用されない）、別の人に承認してもらう。
  - 既知の限界: 比較は記録された identity 文字列で行う。既定の CLI 経路では依頼者は CLI を実行した persona
    （例 `sovereign`）、承認者は onboarding identity の名前になるため、同じ人が両方を行っても検出できない。
    確実に分けるには、承認を chronos / presence-studio の認証済み member（`user:<member_id>`）が行う。
    詳細は [approval-gate-design の職務分離](./approval-gate-design.md#職務分離separation-of-duties)。
- 手順 2 の出力にある記録コマンドは POSIX シェル（sh / bash / zsh）用で、plan・basis・attested-by・有効日数を
  含むすべての値をクォートして表示する。承認は値の hash に結び付くので、表示されたコマンドをそのまま貼り付けて
  実行する。値にバックスラッシュや制御文字は使えない（入力時に拒否される）。
- `--training-use used` / `unknown` は送信を開かないので、承認なしで `--apply --accept` だけで記録できる。
- attestation は tenant profile（`knowledge/personal/tenants/<tenant-slug>.json` の
  `provider_attestations`）に保存され、監査台帳に `tenant.attest_provider` として、実行者と（承認済みなら）
  承認者付きで記録される。`pnpm tenant attest-provider` も同じ経路・同じ条件（`--apply --accept`、
  none は `--request-approval` → `--approval-request-id`）で動く。
- `--valid-for-days` は policy の `attestation_ttl_days`（既定 180 日）を超えられない。期限が切れると再び拒否になる。
- 許可されるのはその tenant だけ。他の tenant に束縛されたプロセスからは attest できない。
- 結果は出力の「LLM availability by data tier」（tier ごとに使える provider と根拠、拒否された provider と理由）と、
  Step 7 の `tenant:activation plan` の `llm_availability` で確認できる。
- 対話型の `pnpm onboarding` でも、バックエンドを選んだ後にモデルを選び、tenant 登録の後に attest を
  選べる（既定は「しない」）。none を選ぶと承認依頼を作り、承認コマンドを表示する。

テナントに属さない material（システム全体のロールの下書きなど）や、個人の material には tenant profile が
無いため、管理者（custody）の種類で attest する。手順と承認の条件は tenant の場合と同じ。

```bash
# インストール単位（system custody）: テナントに属さない confidential material
pnpm onboarding llm attest --custody system --provider claude --training-use none \
  --plan "<契約プラン名>" --basis <規約の URL> --attested-by human:<owner> --request-approval
# 個人単位（person custody）: テナントに属さない personal material。単一利用者のインストールでは
# 現在の operator が本人になる。複数人のときは --principal <id> で区切る
pnpm onboarding llm attest --custody person --provider claude --training-use none ... --request-approval
```

- system の証明（「この provider は学習に使わない」という事実）を承認するのはインストールの所有者
  （`sovereign` / `owner`）。person の証明は、その人が自分の personal material を送ることへの**同意**で、
  学習しないことの証拠にはならない。承認できるのは本人だけで（`--principal <id>` の人を所有者が代わりに
  承認すると拒否される）、本人が自分で開いた依頼を本人が承認するのは自己承認ではなく同意として扱う。
  単一利用者のインストールでは所有者が本人なので、system の証明と自分の同意をそのまま記録できる。
  person の material を送るには、本人の同意に加えて system の証明（または policy の
  `training_use: none` 宣言）が要る。`approved_providers` の例外は学習しないことの証拠にならない。
- 依頼は system の承認領域に置かれ、tenant に束縛されたプロセスからは依頼も記録もできない。
  `--custody system|person` と `--tenant` は併用できない。
- `--custody system` では `--egress local-only`（`--training-use none` と併記）で
  「この provider はこのマシンから出ない」ことを宣言できる（loopback だけで動くランタイムなど）。
  egress のゲートが policy 宣言の `local-only` と同じ `basis: 'local-only'` で許可する。
  送出が起きないので `--plan` は不要だが、根拠（loopback 検証結果など `--basis`）と `--attested-by`
  は必須で、`none` と同じ承認依頼 → 人間の承認 → `--apply --accept --approval-request-id` の流れを取る。
  person custody では宣言できない（本人の同意は「送らない」というインストールの証拠にはならないため、
  `--custody system` で宣言する）。person の material でも system の `egress` 宣言は `none` の証明と
  同じように証拠として読まれる。
- 記録先は `active/shared/runtime/provider-attestations/` の `system/attestations.json`（system）と
  `personal/shared/<owner>.json`（person）。承認の根拠（request id と承認者）も一緒に保存され、根拠の無い
  `none` は読み込み時に無効として扱われる。shipped の `provider-egress-policy.json` には書かない。
- system の証明は tenant の material には使われず、personal の material には本人の同意があるときだけ使われる。
  person の証明は confidential のシステム material には使われない。
- 本人以外（たとえば変更前に所有者）が承認した person の証明は削除されないが、同意としては読まれない。
  本人の承認で記録し直す。

### Step 6: customer stance と organization を結合する（C）

内部組織の準備は customer stance を作らずに始められる。`pnpm onboarding:context organization --tenant-slug <tenant> --organization-id <org> --json` で既存テナントと組織の状態を確認する。組織が未登録なら `pnpm organization init --dry-run` の引数が返る。適用は既存の組織管理コマンドで行い、その権限判定に従う。組織が稼働状態なら `--intent "<request>"` で、同じテナントと組織に限定した `organization work resolve --dry-run` を案内する。

顧客向けの初回業務や tenant activation の記録を作る場合は、以下の customer stance を使う経路に進む。

tenant と organization の結合を dry-run で確認してから適用する。
customer stance がまだなければ、`bind` の `next_action` が既存の stance 作成手順を案内する。
権限を持つオペレーターが stance を用意してから再実行する。

```bash
pnpm onboarding:context bind \
  --customer-slug <customer-slug> \
  --tenant-slug <tenant-slug> \
  --organization-id <organization-id> \
  --dry-run --json
pnpm onboarding:context bind \
  --customer-slug <customer-slug> \
  --tenant-slug <tenant-slug> \
  --organization-id <organization-id> \
  --apply --json
```

この apply は `knowledge/personal/stances/{customer-slug}/onboarding/organization-context.json` と、
tenant に紐づく organization state を作成または再利用する。これは activation ではない。
既に結合済みで書き込みが不要な場合と、結合を適用した直後は、`next_action.argv` が同じ customer・tenant・organization の activation plan を案内する。

Web の初回利用では、既存 first-run の本人登録後に `/setup/company` から会社登録・probe・本人承認・最初の仕事の準備を進められる。対象はその credential が許可する既存 tenant に限る。詳細は [Web 会社設定](../../../docs/developer/COMPANY_WEB_ONBOARDING.ja.md) を参照。

### Step 7: tenant activation を検証して有効化する（C）

通常の経路では検証後に人間が受け入れる。Step 5 の新規社内専用会社の初回有効化だけは別経路で、
既に有効化済みならここで有効化を繰り返さない。

activation は context binding があるだけでは完了しない。registry、organization state、
責任を持つ人間、memory policy に加えて、viewer scope、NHI、service readiness、isolation の
各 probe を明示的に確認する。`--owner-id` には Step 3 の「組織とメンバー」で登録した
承認者を指定する。

```bash
pnpm tenant:activation plan \
  --customer-slug <customer-slug> \
  --tenant-slug <tenant-slug> \
  --organization-id <organization-id>

pnpm tenant:activation activate \
  --customer-slug <customer-slug> \
  --tenant-slug <tenant-slug> \
  --organization-id <organization-id> \
  --owner-id human:<owner> \
  --nhi-id <nhi-id> \
  --check-viewer-scope \
  --check-nhi \
  --check-services \
  --check-isolation \
  --probe-ref viewer_scope=<audit-ref> \
  --probe-ref nhi_provisioned=<audit-ref> \
  --probe-ref service_readiness=<audit-ref> \
  --probe-ref isolation_probe=<audit-ref> \
  --apply --accept
```

`--accept` は人間の受け入れを表す。現状このフラグは CLI 実行者の声明で、attest のような
承認依頼との hash 照合はない。運用では人間が実行すること。成功すると
`knowledge/personal/stances/<customer-slug>/onboarding/tenant-activation/<tenant>/<organization>/<tier>/activation.json`
に activation receipt が保存され、status が `active` になる。receipt には stance、tenant、
organization、tier、owner、NHI、次の行動、operation contract（task lease、heartbeat watchdog、
quota と budget、approval gate、pause と escalation、drift watcher）、各 probe の監査証跡 ref が記録される。

#### probe を実行して証跡を作る

4 つの probe は `probe` サブコマンドがまとめて実行し、activation receipt の隣
（`.../tenant-activation/<tenant>/<organization>/<tier>/probes/`）に証跡 JSON を書き出す。
まず `plan` の `next_action` で、登録、組織との結合、責任者、probe のうち最初に解消すべき項目を確認する。
`probe` は4項目の結果と、結合・組織状態・責任者を含む activation 全体の判定を表示する。
全条件が揃った場合に限り、同じスコープと証跡を参照する `activate_args` と、POSIX シェル用の
`activate_command` が表示される。組織の結合に記録済みの責任者を使う場合、コマンドに手入力の置換は要らない。
probe は activation や NHI 発行を行わない。表示されたコマンドの `--accept` は人間の受け入れを表す。
Web の会社設定でも同じ activation 判定を使い、個別 probe が通っていても未解決の前提条件があれば activation の承認申請を案内しない。

```bash
pnpm tenant:activation probe --customer-slug <customer-slug> --tenant-slug <tenant-slug> \
  --organization-id <organization-id> --nhi-id kyberion://agent/<organization-id>/<agent-slug> \
  [--service <service-id>]...
```

| probe               | probe が確かめること                                                                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolation_probe`   | tenant が strict isolation を宣言し、`check:tenant-registry` が通る                                                                                                        |
| `viewer_scope`      | tenant が登録済み・active で viewer の絞り込みが解決でき、`KYBERION_VIEWER_SCOPE` が `off` でない（許可外 tenant の読み取りはどのモードでも拒否。`warn` は監査記録も残す） |
| `service_readiness` | binding の `default_service_ids` と `--service` の各サービスが `service:preflight` で ready（無ければ「外部サービスなし」で通る）                                          |
| `nhi_provisioned`   | 各 `--nhi-id` が NHI ledger にあり、retired / suspended でない                                                                                                             |

`activate` / `plan` は ref を次の規則で検証する。

- `<scheme>://...`（`audit://`、`probe://` など）は外部の証跡として、受け入れる人間の責任で扱う。
- それ以外はリポジトリ内の実在ファイルでなければならない。probe の証跡 JSON の場合は、同じ scope で
  記録され、その probe が `passed: true` でなければならない。
- `--nhi-id` は `kyberion://agent/<organization-id>/<agent-slug>` の形式で、この組織のものでなければならない。

**NHI について**: `onboard company` は、宣言した AI worker（`ceo-operator`）の NHI
`kyberion://agent/<organization-id>/ceo-operator` を責任者付きで ledger に発行する（結果の
`workerNhiId`）。そのため新しい組織でもそのまま `--nhi-id` に指定すれば `nhi_provisioned` が通る。
個別コマンドで登録したルート 3 では、 governed facade `pnpm nhi` で NHI を発行できる:

```bash
pnpm nhi issue --slug <agent-slug> --organization-id <organization-id> \
  --accountable-human human:<owner> [--tenant-slug <tenant-slug>] --apply
pnpm nhi list --organization-id <organization-id>
```

その他の経路として、同じ組織で mission が staffing した NHI を指定するか、外部の
証跡（`--probe-ref nhi_provisioned=audit://...`）を人間が確認して受け入れる。

`plan` の `blockers` が空になるまで `activate` しない。

`plan` の出力には `llm_availability` も含まれる。データ tier（public / confidential / personal）ごとに、
LLM 作業で使える provider と根拠（`tenant-attestation`、`local-only` など）が表示される。
confidential に外部 provider が無い場合は、mission distill などの LLM 作業が拒否されることを示し、
Step 5.1 の `pnpm onboarding llm attest` を案内する。

### Step 7.1: 設定変更と外部入口の追加

オンボーディング後の service binding、surface、channel、MCP grant、quota、egress の変更も、
JSON を直接編集せず `config-mission` の scoped change として扱う。

```bash
pnpm config-mission create --preset <preset> --tenant <tenant> \
  --probe-ref viewer_scope=<audit-ref> \
  --probe-ref service_readiness=<audit-ref>
pnpm config-mission request-approval --tenant <tenant> --id <cfg-id>
pnpm config-mission apply --tenant <tenant> --id <cfg-id>
```

`brief.json` の `change` は target scope、risk、desired fingerprint、probe refs、approval ref を
保持する。system scope の surface 公開、外部 egress、credential、cross-tenant binding は、
人間の承認と payload hash の一致がなければ apply できない。apply 後は reconcile と receipt を
確認する。失敗したら同じ change を無変更で再実行せず、recovery や rollback point を確認してから再開する。

### Step 8: first-work を洗い出し、レビュー後に実行する（C）

```bash
pnpm onboarding:context first-work \
  --customer-slug <customer-slug> \
  --intent "<最初の依頼>" \
  --dry-run --json
```

分類結果を確認する。

- `solution_project`: Project bootstrap を提案する
- `service_operation` / `routine_operation` / `incident_response` /
  `governance_cadence` / `improvement_experiment`: organization operating model の対応する
  管理単位へ接続する
- 未確定、低 confidence、approval が必要: 実行せず、人間の判断を求める

分類を上書きするフラグは無い。`next_action` が `request_human_confirmation` のままなら、成果物と
管理単位が分かる言い回しに `--intent` を直して dry-run をやり直す（例: 「手順書を整備する」は
`routine_operation` と推定されるが、「新しい顧客オンボーディングポータルを作る」は
`solution_project` / `bootstrap_project` になる）。

activation が `active` でない場合、first-work の apply は fail-closed で拒否される。
`--dry-run` は activation 前でも分類結果を返す(結果の `tenant_activation` が `pending` と出る)ので、
分類をレビューしてから activation の受け入れを判断できる。レビューして受け入れた後にだけ apply する。

```bash
pnpm onboarding:context first-work \
  --customer-slug <customer-slug> \
  --intent "<最初の依頼>" \
  --apply --accept
```

`solution_project` の場合は Project bootstrap の情報も明示する。Web の会社セットアップ
では初回作業の確認前に Project の期間・予算・リソースを入力し、表示された計画を承認する。

```bash
pnpm onboarding:context first-work \
  --customer-slug <customer-slug> \
  --intent "<最初の依頼>" \
  --apply --accept \
  --bootstrap-project \
  --project-id PRJ-<UPPER_SNAKE_OR_DASH_ID> \
  --project-name "<project-name>" \
  --project-summary "<project-summary>" \
  --project-plan '<ProjectPlan JSON>'
```

mission に昇格する仕事は、作成と開始を分けて governed mission controller を使う。
開始前に scope、budget、success condition、外部副作用の approval boundary を再確認する。

```bash
pnpm mission create <mission-id> \
  --tier confidential \
  --tenant-slug <tenant-slug> \
  --organization-id <organization-id> \
  --goal "<最初の依頼>" \
  --success-condition "<受け入れ条件>"
pnpm mission start <mission-id>
```

契約、支払い、外部公開、credential や権限の変更は、first-work review の後も人間の承認なしに確定しない。

#### 最初の委任ミッションを試す

実行中の人間承認を挟まずに委任を試す場合は、既に有効な権限の範囲で、合成データを使う短い内部作業を選ぶ。
開始前に `pnpm mission start <mission-id> --dry-run --json` でスコープと前提条件を確認し、ミッションのゲートと作業内容に必須の人間承認が含まれる場合は、その経路を保留として記録する。
登録済みのミッションは `pnpm mission workflow-select <mission-id>` の `machine_gate_preview` で、テンプレートに明記された人間・レビュー担当の確認ゲートを調べる。監査台帳による保留、委任先、権限、証跡は、実行前にそれぞれのゲートで確認する。

1. `pnpm onboarding llm show`（テナント経路では `--tenant <tenant-slug>` を付ける）で対象スコープの backend とモデルを確認する。Codex CLI や Claude Code に学習利用を許さない条件で委任する場合は、実際のアカウントに対応する有効な attest（Step 5.1 の `training_use: none`）と、各送信経路の `training_use: no_training` を確認する。データ利用条件は委任、助言、コンテキスト圧縮、判定、蒸留の経路ごとに決まる。条件が揃わなければ、送信を保留して Step 5.1 の事前確認に戻る。ローカル接続の確認には別途 `local_only` のプローブを利用できる。試行中に attest や権限を変更しない。
2. ミッションコントローラーで開始し、タスクを WorkItem としてワーカーに委任する。各タスクの担当、成果物、検証結果を WorkItem の証跡で照合する。委任の受付だけで完了とせず、必要な独立レビューを含め、ミッションの終端状態まで確認する。
3. 結果には実行したモデルとデータ利用条件、完了した委任タスク数、実行中に発生した承認要求数、終端状態を残す。スタブやテスト用のゲートで検証した場合は、実際に通った段階と代替した処理を明記する。実モデルによる一周は、実モデルが委任を受けた証跡と、同じミッションが終端まで進んだ証跡の両方で確認する。オンボーディングに還元するのは再利用できる手順と診断結果に絞り、知識昇格は既存のレビューを通す。

`local_only` の試行では、接続先を選んだ後、委任経路の候補をローカル backend に限定し、外部へのフォールバックを無効にする。カタログに表示された選択に加え、実行ログで各モデル呼び出しが実際に解決した backend と接続先を確認する。Ollama を OpenAI 互換経路で使う場合は、対象のホストで `/v1` の接続確認を行う。
Ollama をクラウド機能無効で起動済みなら、`pnpm onboarding llm probe-local --url http://127.0.0.1:11434/v1 --model <installed-model> --json` で、ループバックに限定した合成タスクの委任と結果照合を試せる。初回の読み込みで `timed_out` が出た場合は `--timeout-ms` で待ち時間を延ばせる（上限 180 秒）。このコマンドが確認するのはモデルへの委任と応答であり、ミッションの終端状態は手順 3 の証跡で確認する。

### Step 9: 完了を確認する（D）

```bash
pnpm pipeline vital-check
pnpm pipeline --input pipelines/baseline-check.json
```

baseline が `all_clear` になれば完了である。`needs_attention` が残る場合は Step 0 の表で
失敗層を確認し、Step 4 の対処を行う。

### Step 10: 組織の運営を始める（E）

activation 後の組織は、目的・サービス・定常業務・定例・意思決定を `pnpm organization` の
governed facade で登録して回す。状態ファイル（`active/organizations/`）は直接編集しない。
書き込み系は `--dry-run` か `--apply` のどちらかが必須で、confidential tier では
`--tenant-slug` を明示する。全サブコマンドは `pnpm organization help` で確認できる
（引数なしの `pnpm organization` は運営モデルのカタログ JSON を出す）。

```bash
export KYBERION_BASE_ROLE=sovereign   # organization の書き込みに必要（操作シェルの前提を参照）
O="--organization-id <organization-id> --tier confidential --tenant-slug <tenant-slug>"

# 1. 現状を見る（未登録の項目と次の行動が出る）
pnpm organization status $O

# 2. 目的と目標
pnpm organization purpose set $O --name "<組織名>" --purpose "<存在目的>" --owner-role ceo --apply
pnpm organization objective add $O --objective-id <obj-id> --title "<目標>" --horizon 2026Q4 --owner-role ceo --apply

# 3. 提供するサービス（domain → service の順。`onboard company` は org-chart の domain を登録済み）
pnpm organization domain add $O --domain-id <domain-id> --name "<領域名>" --owner-role <role> --apply
pnpm organization service add $O --service-id <svc-id> --domain-id <domain-id> --name "<サービス名>" \
  --outcome "<顧客成果>" --owner-role <role> --consumer <consumer> --apply

# 4. 定例と意思決定（decision は既存の cadence に属し、proposed から始まる）
pnpm organization cadence add $O --cadence-id weekly-review --name "週次レビュー" --cadence-type weekly \
  --schedule "Mon 09:00 JST" --owner-role ceo --apply
pnpm organization decision add $O --decision-id <dec-id> --cadence-id weekly-review --title "<論点>" \
  --decision-owner ceo --due-at <ISO8601> --option "<案A>" --option "<案B>" --apply

# 5. 定常業務（自動実行できるのは pipelines/ の governed pipeline だけ。
#    runbook 型は --execution-ref に operation scope 内の実在パスが必要）
pnpm organization operation add $O --operation-id <op-id> --name "<業務名>" --operation-type scheduled \
  --owner-role <role> --trigger-kind schedule --trigger-expression "0 8 * * *" --timezone Asia/Tokyo \
  --execution-kind pipeline --execution-ref pipelines/vital-check.json --record-status active --apply
```

定常業務の実行は、scope を選んでから行う（tick / execute は dry-run でも scope 選択を要求する）。

```bash
pnpm scope use --tier confidential --tenant <tenant-slug> --organization <organization-id>
pnpm organization operation run execute $O --operation-id <op-id> --run-id <op-id>-<YYYYMMDD> --apply
pnpm organization operation tick $O --apply   # 期限の来た業務を 1 回ずつ実行し、中断した run を blocked に回収する
pnpm organization operation run list $O --operation-id <op-id>
```

意思決定は `decision transition` で `proposed → pending_approval → approved → implemented` と進める。
承認には `--rationale` と `--approval-ref <channel:id>` が要る。サービスの稼働状態は
`organization service state set` で観測値として記録し、`status` が「Unobserved services」を
出さなくなるまで埋める。運営の定期確認は `pnpm organization status $O` と
`pnpm organization reconcile $O --dry-run` で行う。

### Step 11: 目標から作業へ（E）

組織の目標（objective）を測れる形にし、関連する project で仕事を進める。
必要に応じて [Track](../../../docs/GLOSSARY.md#track) でリリースや変更の進行を管理する。

```text
organization ─ purpose ─ objective ─ key result（計測できる指標）
     │
     ├─ project（organization_id で組織に属し、objective_ids で目標を指す）
     │     ├─ track（リリースや変更の進行、ゲート、成果物要件）
     │     ├─ mission（--project-id でプロジェクトに属し、必要に応じて --track-id を指定）
     │     └─ work item（担当、依存関係、実行スコープを持つ作業レコード）
     └─ dot（常駐エージェント。goal_ref で objective を指し、KR を自動で計測・改善提案する）
```

目標と作業をつなぐのは project の `objective_ids`（`--objective-ids`）である。mission と work item は
project を通して目標にたどれる。指定した objective はその組織の purpose に存在するかが検証され、
`organization status` は目標の行の下に、その目標を指す project を並べる。

```bash
export KYBERION_BASE_ROLE=sovereign
O="--organization-id <organization-id> --tier confidential --tenant-slug <tenant-slug>"

# 1. 目標に key result（KR）を付ける。自動で計測する指標
#    （org_metric: open_incidents / overdue_operations / pending_decisions / unhealthy_services、
#     file: リポジトリ内 JSON の値、probe、signal_ratio）か、人が値を記録する manual を選ぶ。
#    形式は pnpm organization help を参照
pnpm organization objective kr add $O --objective-id <obj-id> --kr-id <kr-id> --title "<指標>" \
  --metric-json '{"source":"org_metric","metric":"open_incidents"}' --target 0 --direction decrease --apply
pnpm organization objective kr add $O --objective-id <obj-id> --kr-id <kr-id> --title "<アンケートなど>" \
  --metric-json '{"source":"manual"}' --target 40 --direction increase --apply

# 2. KR を計測し、status で目標ごとの進捗を見る（dot が無い組織でもこれで進捗が動く）。
#    Kyberion の外で測った値（manual の KR、ファイルの無い file の KR など）は record で記録する
pnpm organization objective kr measure $O --apply
pnpm organization objective kr record $O --objective-id <obj-id> --kr-id <kr-id> --value 30 --apply
pnpm organization status $O        # Objective: <目標> — 50% (kr-a 100%, kr-b 0%)

# 3. 目標のための project を作り、作業場所（project-os）を用意して active にする。
#    --objective-ids で目標を指す（後から pnpm project update PRJ-<ID> --objective-ids でも付けられる）
pnpm project create --project-id PRJ-<ID> --name "<名前>" --summary "<何をするか>" \
  --tier confidential --organization-id <organization-id> --tenant-slug <tenant-slug> \
  --objective-ids <obj-id> --plan '<計画 JSON>'
pnpm project scaffold PRJ-<ID>
pnpm project update-status PRJ-<ID> --status active

# 4. project の下で mission を始める（--project-path は project から自動で決まる）。
#    業務の仕事は --mission-type を明示する（development / operations /
#    operations_report / meeting_facilitation / document_production /
#    presentation_production / video_production。省略すると開発用の 8 段階タスク
#    (code-change-aidlc) になり、文書仕事でも build・PR 前提の受入条件が付く。
#    文書・マニュアル類は document_production、スライドは presentation_production、
#    動画は video_production を選ぶ）
pnpm mission kickoff MSN-<TOPIC>-<YYYYMMDD> --tier confidential --tenant-slug <tenant-slug> \
  --organization-id <organization-id> --project-id PRJ-<ID> --mission-type operations \
  --goal "<この mission で達成すること>" --success-condition "<受け入れ条件>"

# 5. WorkItem の作成時に project と mission の実行スコープを指定する
pnpm work create-item --item-id WI-<ID> --title "<作業>" --description "<目的と完了条件>" \
  --project-id PRJ-<ID> --organization-id <organization-id> --tenant-slug <tenant-slug> \
  --mission-id MSN-<...> --work-shape solution_project
pnpm work list-items --project-id PRJ-<ID> --tenant-slug <tenant-slug>
# 既存の NEXT_TASKS.json を使う手順では、project の Work Graph を投影する
pnpm work project-next-tasks --mission-id MSN-<...> --project-id PRJ-<ID> --tenant-slug <tenant-slug>          # 差分を確認
pnpm work project-next-tasks --mission-id MSN-<...> --project-id PRJ-<ID> --tenant-slug <tenant-slug> --apply  # 投影を更新
```

注意点:

- WorkItem の関連付けは作成時の `--mission-id` などの実行スコープ、担当は WorkItem の
  リース、作業の依存関係は `--dependencies` で管理する。`project-next-tasks` は指定した
  project と tenant の Work Graph を、指定した mission の `NEXT_TASKS.json` に投影する。
  投影先の mission ID は出力先を指定するため、適用前に差分を確認する。

- `file` 型の KR は、参照する JSON ファイルが存在しないと計測できない（`measure` が警告を出し、
  その目標は「unmeasured」のままになる。KR が 1 つでも未計測なら目標全体の進捗も出ない）。
  ファイルを用意できないうちは `objective kr record` で値を記録すれば進捗が出る。
- `manual` 型の KR は `measure` では計測されない。`record` で記録した値が最新の計測値になる。
- mission は company stance の identity を要求する（`--organization-id` が `knowledge/personal/stances/<org>/` の
  stance を選ぶため）。Step 5 の後に stance で `onboarding apply` を済ませておく。
- 朝会（`pipelines/organization-standup.json`）と振り返り（`organization-retro.json`）は、
  運用・決定・目標の変化を組織ごとにまとめて `active/organizations/.../artifacts/report/` に保存する。
  動きの無い組織は出力されない。
- 目標を自動で追いかけさせたい場合は dot charter（`dots/README.md`、
  `knowledge/product/architecture/resident-dot-model.md`）で `goal.goal_ref` に objective を指定する。
  稼働中の dot は KR を定期的に計測し、改善の work item を提案する。

## 4. オンボーディング後の調整（任意）

次のものはオンボーディングの必須手順ではない。必要になったときに使う。

| 目的                                              | コマンド                                                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------ |
| provider 選択（browser、OCR、STT など）の調整     | `pnpm kyberion seam select list` / `explain` / `calibrate` / `rules set` |
| 外部送信の状況を見る                              | `pnpm egress:report`                                                     |
| サブエージェント定義の生成                        | `pnpm agents:generate`                                                   |
| AGY SDK の導入                                    | `pnpm agy:sdk-setup --apply`                                             |
| surface、channel、MCP grant、quota、egress の変更 | `pnpm config-mission ...`（Step 7.1）                                    |

## 5. 再開・停止・ロールバック

途中の状態は削除してやり直さず、状態を確認してから再開する。

```bash
pnpm onboarding:context show --customer-slug <customer-slug> --json
pnpm tenant:activation reconcile \
  --customer-slug <customer-slug> \
  --tenant-slug <tenant-slug> \
  --organization-id <organization-id>
pnpm tenant:activation resume ... --apply --accept
pnpm tenant:activation suspend ... --reason "<reason>" --apply --accept
pnpm tenant:activation rollback ... --reason "<reason>" --apply --accept
```

activation を suspend すると、tenant の task-scoped grant は取り消される。再開するときは
probe をやり直し、同じ activation receipt を更新する。offboarding 済みや archived の tenant では、
tenant に紐づく読み書き、memory retrieval、NHI、grant、projection が fail-closed になる。

identity をやり直す場合は `pnpm onboarding reset` を使い、生成物を手で消さない。

## 6. 完了条件

全ルート共通:

- `pnpm env:bootstrap` と `pnpm kyberion doctor` が成功している
- アクティブな profile に identity と onboarding summary が保存されている
- `pnpm pipeline vital-check` が成功し、baseline-check が `all_clear` である

ルート 2・3 ではさらに:

- tenant registry の正本が一意で `active`、`check:tenant-registry` が成功している
- customer stance、tenant、organization の binding が一致している
- activation receipt が `active` で、必須の probe すべてと人間の受け入れが記録されている
- scope chain が `tenant_slug → organization_id → project_id → mission_id → task_id` の typed context で保持されている
- first-work が dry-run でレビュー済みで、実行形と approval boundary が確定している
- 最初の外部効果が人間の承認の内側にある
- （Step 10）purpose と少なくとも一つの service / operation / cadence が登録され、
  `pnpm organization status` に次の行動が明示されている
- （Step 11）目標に計測できる KR があり、`organization status` に進捗が出ていて、
  目標を `objective_ids` で指す project が active で mission が紐付いている

## 関連文書

- [Phase Protocol: Onboarding](./phases/onboarding.md)
- [docs/QUICKSTART.md](../../../docs/QUICKSTART.md)
- [docs/INITIALIZATION.md](../../../docs/INITIALIZATION.md)
- [テナント追加手順](./tenant-onboarding-procedure.md)
- [entity-scope-hierarchy](../architecture/entity-scope-hierarchy.md)
- [stance-tenant-customer-model](../architecture/stance-tenant-customer-model.md)
- [docs/SURFACES.md](../../../docs/SURFACES.md)
- [Tenant / Organization / Onboarding / Autonomous Operations 統合計画](../../../docs/developer/improvement-plans-archive/2026-08/TENANT_ORGANIZATION_ONBOARDING_AUTONOMY_PLAN_2026-08-15.ja.md)

## 外部操作の接続と権限委任

GitHub の認証やブラウザへの接続だけでは、自律実行の権限は付かない。identity と接続設定の後、[外部操作のオンボーディング](../orchestration/onboarding-action-authority.md)で操作・対象・期限を確認し、本人承認してから適用する。Concierge の設定画面でも同じ申請・承認・適用・取消しを行う。個人利用では person scope を使い、架空の tenant は作らない。

### 常設の外部権限を渡さずに始める

個人の初期設定では、実行用 identity の有効化と外部操作の委任を別々に選べる。
`onboarding apply` が表示する `activation-input.json` は `mode: activate`、`grants: []` の
有効化専用プランである。期限と対象 identity を確認してから、表示された `preview` → `request` を進める。
人間が依頼を承認し、その同じ依頼 ID に `apply` すると provisioned identity が active になる。
これだけでは GitHub やブラウザへの常設送信権限は付かない。

初回の PR 作成などは、送信先・コミット・本文を固定した個別の承認依頼として進められる。
ヘッドレスなエージェント実行でも依頼 ID と完全な内容の確認先が表示されるため、
人間が確認して承認した後、同じコマンドを再実行する。内容が変われば再確認が必要になる。
繰り返す公開データの操作だけを委任したい場合は、対象を限定した別の `grant` プランを確認する。
既存 charter の失効・停止・取消しを、有効化専用プランで解除することはできない。
