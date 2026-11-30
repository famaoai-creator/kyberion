---
title: Sandbox 概念の統一計画（Envelope・Substrate・Promotion）
kind: plan
status: active
last_updated: 2026-11-30
tags:
  [
    plan,
    sandbox,
    isolation,
    secure-io,
    scope-envelope,
    workspace,
    cloudflare-os,
    harness,
    governance,
  ]
---

# Sandbox 概念の統一計画（Envelope・Substrate・Promotion）

## 0. 結論

1. **隔離の仕組みを「Sandbox」という一つの概念で表す。** Sandbox は、主体に紐づく実行の単位で、次の 3 部品と所有・寿命の属性からなる。
   - **Envelope**（許可の範囲）: 何をしてよいか。狭める方向にしか変えられない。
   - **Substrate**（実行基盤）: どこで動き、どの強さで守られるか。
   - **Promotion**（持ち出し）: 中で作ったものを外へ出す唯一の関門。
2. **守りの強さ（enforcement level）を必ず宣言する。** `cooperative` / `process` / `os` / `remote` のどれかを Sandbox が持ち、文書・ログ・UI では `sandbox(cooperative)` のように併記する。"sandbox" という言葉が実態以上に安全に聞こえる問題は、この併記で防ぐ。
3. **secure-io は Sandbox の部品ではなく、Envelope を強制する門番（reference monitor）と位置づける。** どの Substrate の上でも、secure-io が Envelope を検査する。
4. **tenant・tier・lease・mission は Sandbox に含めない。** tenant と tier は Envelope が参照するデータの分類、lease は Sandbox の寿命を管理する部品、mission は Sandbox を持つ側である。
5. **最初の適用先は評価用の harness probe とする。** 現状で隔離が無く、効果が一番はっきりしているため。ここで無理なく書けることを、概念が成立している証拠とする。

## 1. 前提となる事実

| 事実                                                                                                                                                                                                                                                | 出典                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| secure-io 層（tier-guard、path-guard、egress-policy、shell-command-policy）は、すべて Node プロセスの中で fs・spawn・fetch の直前に検査する。生の `fs` を直接呼ぶコードは通過する。OS の閉じ込め（seccomp・namespace・Landlock など）は使っていない | `libs/core/secure-io.ts`、`libs/core/secure-io-path-guard.ts`、`libs/core/tier-guard.ts`                        |
| "sandbox" を名乗る唯一のモジュールは provider 中立の `SandboxPolicy`（DH-11）。`enforcement: full \| partial` を持ち、`requireSandboxEnforcement` が `partial` を拒否する。OS レベルの強制は codex の `--sandbox` などプロバイダ側に委ねている      | `libs/core/shell/sandbox-policy.ts:14-15, 320, 358, 371`                                                        |
| 権限を狭める仕組みが二重にある。`SandboxPolicy`（`intersectSandboxPolicies`）と `ScopeEnvelope.policy`（`narrowScopeEnvelope`）が、それぞれ別の AsyncLocalStorage で動く                                                                            | `sandbox-policy.ts:52, 207`、`scope-envelope.ts:316, 435, 460`                                                  |
| ファイルの隔離は workspace-ledger（`scratch-dir` / `git-worktree` / `git-index`）が担う。所有者・lease・TTL・回収はあるが、結果を外へ出す関門はなく、呼び出し側が個別にコピーしている                                                               | `libs/core/workforce/workspace-ledger.ts:29, 307, 319`、`knowledge/product/architecture/workspace-isolation.md` |
| 副作用の隔離は Cloudflare OS の held effect が担う。simulate → decide → apply → revert の流れを持つ。Governed Code Mode は `node --permission` の子プロセスで、env を空にして fetch を外す                                                          | `libs/core/governance/cloudflare-os-control-plane.ts:572, 725, 739, 905`                                        |
| ファイルの巻き戻しは mission git のチェックポイント、副作用の巻き戻しは held effect の revert で、別々に動く                                                                                                                                        | `libs/core/mission/mission-git.ts`、`cloudflare-os-control-plane.ts:725`                                        |
| 評価用の harness probe は隔離されていない。コード自身が "no fs sandbox"、"unsandboxed" と記している。結果は sha256 manifest の再検証後にだけ採用する                                                                                                | `libs/core/harnessing/probe-runner.ts:71`、`recursive-session.ts:338, 475`                                      |
| concept-registry に sandbox・isolation・workspace の項目は無い                                                                                                                                                                                      | `knowledge/product/governance/concept-registry.json`                                                            |
| 実行環境の Node は v24 系（`engines.node >=24.0.0`）で、`--permission` が使える                                                                                                                                                                     | `package.json:19`                                                                                               |

## 2. 概念の定義

### 2.1 Sandbox

> **Sandbox** — 主体に紐づく実行の単位。Envelope（許可の範囲）、Substrate（実行基盤と守りの強さ）、Promotion（持ち出しの関門）と、所有者・寿命の属性を持つ。子の Sandbox は親の Envelope を狭めた範囲でしか作れない。

| 部品          | 決めること               | 中身                                                                                                                                                                    |
| ------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Envelope**  | 何をしてよいか           | 読める tier・テナント、書き込み先の root、通信先、実行してよいコマンド、渡してよい秘密情報、許される副作用の種類、使える推論バックエンド                                |
| **Substrate** | どこで動き、どう守るか   | 種類（scratch-dir、git-worktree、git-index、child-process、provider-sandbox、browser-iframe、remote）と守りの強さ                                                       |
| **Promotion** | 結果をどう外に出すか     | `commit`（owner の git commit）、`apply`（held effect の適用）、`publish`（`writeScopedArtifact`・surface 公開）、`adopt`（manifest を検証して採用）、`discard`（破棄） |
| 所有者・寿命  | 誰のもので、いつ消えるか | 所有者（mission / task / session）、lease、TTL、回収。workspace-ledger の仕組みをそのまま使う                                                                           |

### 2.2 守りの強さ

| 強さ          | 意味                                                     | 例                                                                                      |
| ------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `cooperative` | プロセス内の検査だけ。secure-io を経由しないコードは通る | 現在の secure-io、tier-guard、scope-envelope                                            |
| `process`     | 別プロセスで、OS が権限を制限する                        | `node --permission`、env を空にした子プロセス、テナントごとの HOME・`CLAUDE_CONFIG_DIR` |
| `os`          | OS やプロバイダの sandbox が閉じ込める                   | codex `--sandbox`、ブラウザの sandboxed iframe                                          |
| `remote`      | 別のマシン・コンテナで動く                               | 将来のリモート実行                                                                      |

`SandboxPolicy.enforcement` の `full` / `partial` は、「宣言した強さを Substrate が実際に満たすか」の判定として残す。

### 2.3 Sandbox ではないもの

| 概念                       | Sandbox との関係                                           |
| -------------------------- | ---------------------------------------------------------- |
| tenant・tier               | Envelope が参照するデータの分類ラベル                      |
| lease                      | Sandbox の寿命を管理する部品                               |
| mission・WorkItem          | Sandbox を持つ側。一つの mission が複数の Sandbox を持てる |
| secure-io                  | Envelope を強制する門番                                    |
| co-session・peer messaging | 連絡の経路で、権限の境界ではない                           |
| ViewerContext              | HTTP の閲覧者の範囲。Envelope の作り方の一つとして参照する |

## 3. 不変条件

1. **狭める方向だけ**: 子の Envelope は、親の Envelope を超えない。
2. **強さは正直に宣言する**: Sandbox は守りの強さを持ち、宣言した強さを満たせない Substrate では起動しない。作業の種類ごとに必要な最低限の強さを方針ファイルで定める。
3. **Promotion 以外の出口はない**: Sandbox の中で作ったファイル・副作用・データは、Promotion を通らないと外に出ない。
4. **越境はすべて記録する**: Promotion と拒否は、既存の監査チェーンに Sandbox の ID 付きで残す。

## 4. 既存の仕組みとの対応

| 既存の仕組み                  | Envelope                           | Substrate（強さ）                             | Promotion                             |
| ----------------------------- | ---------------------------------- | --------------------------------------------- | ------------------------------------- |
| mission worktree・mission git | mission の scope envelope          | git-worktree（cooperative）                   | commit（mission owner）               |
| workspace-ledger の scratch   | 呼び出し元の envelope              | scratch-dir（cooperative）                    | **無い**（呼び出し側が個別にコピー）  |
| Cloudflare OS の held effect  | scope envelope ＋ provenance taint | 副作用の journal（cooperative）               | apply / revert                        |
| Governed Code Mode            | 通信なし・env なし                 | child-process（process）                      | 結果 JSON を返す                      |
| 隔離されたプロバイダ実行      | `SandboxPolicy` ＋ ツール許可      | provider-sandbox（os または process）         | 出力の受け取り                        |
| テナント用の claude CLI 実行  | テナントの envelope                | 隔離した HOME・`CLAUDE_CONFIG_DIR`（process） | 出力の受け取り                        |
| plugin view                   | plugin grant                       | browser-iframe（os）                          | postMessage の経路                    |
| harness probe・評価           | **無い**                           | 実行ディレクトリ（**無し**）                  | adopt（manifest の再検証）            |
| desktop promotion transaction | 呼び出し元の envelope              | ファイル（cooperative）                       | commit（backup と sha256 の照合付き） |

## 5. 統一すると見える穴

| 穴                                                             | 影響                                                       | 対応する段階 |
| -------------------------------------------------------------- | ---------------------------------------------------------- | ------------ |
| 評価用の harness probe に Envelope と Substrate が無い         | 評価中のコードが通信・リポジトリ書き込みをしても止まらない | SB-01        |
| `SandboxPolicy` と `ScopeEnvelope.policy` が別々に権限を狭める | 片方だけ狭めて、もう片方の検査が漏れる                     | SB-02        |
| 守りの強さを宣言する場所が `SandboxPolicy` にしかない          | cooperative の実行が安全な実行に見える                     | SB-03        |
| scratch workspace に持ち出しの関門が無い                       | 結果のコピーが監査に残らない                               | SB-04        |
| ファイルの巻き戻しと副作用の巻き戻しが別々                     | 片方だけ巻き戻った状態で mission が終わる                  | SB-05        |

## 6. 段階計画

| 段階                                 | 内容                                                                                                                                                                                                                                                                          | 完了を確認する証拠                                                                                                                                                        |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SB-00 概念の登録**                 | concept-registry に `sandbox` を追加し、正本として `knowledge/product/architecture/sandbox-model.md` を作る。§2〜§4 の定義・不変条件・対応表を移す。`workspace-isolation.md`・`multi-provider-coexecution-contract.md`・GLOSSARY から参照する                                 | `concept-registry` ゲートの通過。既存文書に Sandbox の別定義が無いこと                                                                                                    |
| **SB-01 評価用 Sandbox（試行）**     | harness probe を Sandbox で実行する。Envelope は「通信なし・書き込みは実行ディレクトリだけ・秘密情報なし」。Substrate は `node --permission --allow-fs-write=<実行ディレクトリ>` の子プロセス（process）。Promotion は「manifest を検証できたら adopt、できなければ discard」 | probe が fetch、または実行ディレクトリ外への書き込みをすると失敗するテスト。正常な probe の結果が従来どおり採用されるテスト。probe-runner の "no fs sandbox" の記述を削除 |
| **SB-02 Envelope の一本化**          | `SandboxPolicy` の書き込み root・通信・ネットワーク許可先を `ScopeEnvelope.policy` に統合し、AsyncLocalStorage を一つにする。旧 API は互換アダプタとして残し、置き換えが終わったら retire する                                                                                | 狭める処理のテストが一系統で通ること。`withSandboxPolicy` の新しい呼び出しが増えないことを境界テストで確認                                                                |
| **SB-03 守りの強さの宣言**           | Sandbox の記録に `enforcement` を持たせ、作業の種類（execution shape・リスク区分）ごとの最低限の強さを方針 JSON に定める。満たせない場合は `requireSandboxEnforcement` と同じく起動を拒否する                                                                                 | 最低限より弱い Substrate で起動すると拒否されるテスト。監査ログに強さが記録されること                                                                                     |
| **SB-04 Promotion の関門**           | workspace-ledger の scratch に `promote` / `discard` を追加する。`writeScopedArtifact` は、Sandbox の中から出すものを Promotion 経由で受け付ける                                                                                                                              | Promotion を経ないコピーをゲートが検出するテスト。Promotion が監査に Sandbox の ID 付きで残ること                                                                         |
| **SB-05 ファイルと副作用の一括処理** | 同じ Sandbox の git チェックポイントと held effect を一つの単位で扱い、`assertMissionFinishable` を両方の精算状況の確認に広げる                                                                                                                                               | 片方だけ巻き戻した状態では mission を終了できないテスト                                                                                                                   |
| **SB-06 既存の隔離の書き直し**       | Governed Code Mode、隔離されたプロバイダ実行、テナント用の claude CLI、plugin view を Substrate の種類として表す。挙動は変えず、記録と宣言だけ揃える                                                                                                                          | 各経路の監査ログに Sandbox の ID・強さが出ること。既存テストの通過                                                                                                        |

SB-00 と SB-01 を先に行い、SB-01 の結果を見て SB-02 以降の範囲を確定する。SB-01 で 3 部品に無理なく当てはまらなかった場合は、概念の定義（§2）に戻る。

## 7. やらないこと

- Kyberion 全体を OS レベルで閉じ込めること（コンテナ化・microVM の導入）。必要になった時点で `remote` の Substrate として追加する。
- tenant・tier・lease の定義の変更。
- 既存 API の一括改名。旧名は互換のために残し、置き換えた分から retire する。

## 8. リスクと対策

| リスク                                              | 対策                                                                                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| "sandbox" が実態以上に安全に聞こえる                | 守りの強さの併記を必須にする。cooperative の Sandbox を安全境界として説明しない                               |
| 何でも Sandbox と呼ぶ大きすぎる概念になる           | §2.3 の「Sandbox ではないもの」を正本に書き、concept-registry で重複定義を止める                              |
| AsyncLocalStorage の統合で検査が漏れる              | SB-02 は互換アダプタを挟み、新旧の判定が一致することをテストで確認してから切り替える                          |
| `node --permission` の制限で既存の probe が動かない | SB-01 では対象の scenario を絞って始め、失敗した probe は従来の実行に戻さず、原因を記録して Envelope を見直す |

## 9. 決めること

| 項目                                | 案                                                                                 |
| ----------------------------------- | ---------------------------------------------------------------------------------- |
| 所有者・寿命を 4 つ目の部品にするか | 本計画では Sandbox の属性として扱い、workspace-ledger の lease・TTL をそのまま使う |
| 作業の種類ごとの最低限の強さ        | SB-03 で方針 JSON の初期値を提案し、オーナーが承認する                             |
| Promotion の種類を増やす手続き      | 種類は §2.1 の 5 つに固定し、追加は concept-registry の更新と合わせて行う          |

## 10. 関連

- [Workspace isolation](../../../knowledge/product/architecture/workspace-isolation.md)
- [Multi-provider co-execution contract](../../../knowledge/product/governance/multi-provider-coexecution-contract.md)
- [Scope governance plane](../../../knowledge/product/architecture/scope-governance-plane.md)
- [Runtime storage layout](../../../knowledge/product/architecture/runtime-storage-layout.md)
- [推論の資格情報と claude CLI の隔離（設計）](./CLAUDE_CLI_TENANT_CREDENTIAL_DESIGN_2026-11-16.ja.md)
- [Concept registry workflow](../../../knowledge/product/governance/concept-registry-workflow.md)
