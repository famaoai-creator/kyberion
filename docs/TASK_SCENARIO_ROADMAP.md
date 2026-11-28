---
title: Task Scenario Roadmap
category: Product
tags: [taskscenario, roadmap, automation, operations]
importance: 6
last_updated: 2026-07-13
---

# Task Scenario Roadmap

この文書は、Kyberion の `TaskScenario` レイヤーを「業務成果物」単位で使うための実装ロードマップです。

`USE_CASES.md` は引き続き広い自動化カタログの canonical source です。
このロードマップは、その上に重ねる repeatable task の入口をまとめます。

## 目的

- 初回だけ軽い推論と条件確認を行う
- 以後は保存済み profile と pipeline-template で反復実行する
- 送信や承認の境界を approval boundary で明示する

## Quickstart

この短い手順は、コピーしてすぐ動かしたい人向けです。

- [TaskScenario Quickstart](./TASK_SCENARIO_QUICKSTART.md)

## Current flow

1. Discover available tasks with `pnpm task:list`.
2. Initialize a saved profile with `pnpm task:init <task-id> --answers-json '<json>'`.
3. Review the dry-run plan with `pnpm task:run <task-id> --dry-run`.

## 初期シナリオ

### 1. `meeting-participation-request`

- User phrase example: `このミーティングに参加して。要点とアクションアイテムを整理して。`
- Business outcome: 会議URLと役割を確認し、参加前の実行プラン、会議後の要点、アクションアイテムを揃える
- Input sources: meeting URL, meeting operations profile, mission context, meeting environment
- First-run reasoning / setup questions: URL、参加時の役割、発言許可（既定は聞くだけ・発言なし）
- Repeat-run behavior: 保存済み profile を使って preflight と参加準備を再利用する
- Output artifacts: `meeting-participation-brief.json`。承認済みの brief で参加し、キャプチャが有効な場合は、参加後にトランスクリプトと会議後処理の成果物を個人領域に保存する。
- Approval boundary: 会議中の発言と外部共有は要承認、既定は `notify-only`
- Existing pipeline-template: `knowledge/product/pipeline-templates/meeting-proxy-workflow.json`
- Implementation status: scenario + user-facing guided intake を追加済み

### 2. `daily-email-triage`

- User phrase example: `毎朝メールを整理して`
- Business outcome: 重要メールの抽出、要約、返信下書きの作成
- Input sources: Gmail
- First-run reasoning / setup questions: 重要判定の条件、返信下書きの許容範囲、送信前の人間承認条件
- Repeat-run behavior: 保存済み profile を読み、朝の triage を定型実行する
- Output artifacts: `email-triage.md`, `reply-drafts.json`
- Approval boundary: `send_email` は要承認、既定は `draft-only`
- Existing pipeline-template: `knowledge/product/pipeline-templates/email-triage-workflow.json`
- Implementation status: scenario + workflow + CLI profile path を追加済み

### 3. `meeting-action-items`

- User phrase example: `会議が終わったらTODOをまとめて`
- Business outcome: 会議 transcript から action item を抽出して次アクションを整える
- Input sources: 個人 Artifact 領域に保存済みの会議トランスクリプト
- First-run reasoning / setup questions: 何を action item とみなすか、責任者と期限の扱い、共有先
- Repeat-run behavior: 会議後に `pnpm task:run meeting-action-items --execute` を実行し、抽出結果を保存する
- Output artifacts: `action-items-extracted.json`、`speaker-fairness.json`（話者情報がない旨の記録）
- Approval boundary: 要約共有とフォローアップ送信は要承認。CLI 実行は個人向け下書きの生成まで
- Existing pipeline-template: `knowledge/product/pipeline-templates/meeting-facilitation-postprocess.json`
- Implementation status: CLI から個人向け下書きを生成可能。会議終了イベントからの自動起動は未接続

### 4. `email-filter-and-organize`

- User phrase example: `メールを条件ごとにラベル整理して`
- Business outcome: メールサービスを問わず、検索条件と分類ルールから整理計画を作る
- Input sources: email
- First-run reasoning / setup questions: provider、検索条件、分類ルール、ラベル、アーカイブと削除の境界
- Repeat-run behavior: 保存済み profile を読み、provider adapter に検索・ラベル操作を委譲できる計画を再利用する
- Output artifacts: `email-filter-report.md`
- Approval boundary: 削除とprovider側フィルター作成は要承認、既定は `draft-only`
- Existing pipeline-template: `knowledge/product/pipeline-templates/email-filter-and-organize-workflow.json`
- Implementation status: provider-neutral scenario + plan template + CLI smoke を追加済み。実際の外部書き込みはprovider adapter接続後に有効化する

### 5. `meeting-to-proposal-pptx`

- User phrase example: `商談メモから提案資料を作って`
- Business outcome: 会議メモから提案書デッキを生成する
- Input sources: meeting notes, client context, deck preference profile
- First-run reasoning / setup questions: デッキの目的、対象読者、ブランド適用、修正許容範囲
- Repeat-run behavior: profile 化された deck preference を使って同じ構成で生成する
- Output artifacts: `proposal-deck.pptx`, `deck-brief.json`, `presentation-approval-gate.json`
- Approval boundary: 顧客送付前の編集、外部共有、最終送信は要承認
- Existing pipeline-template: `knowledge/product/pipeline-templates/meeting-to-pptx-workflow.json`
- Implementation status: 選択テナントの所属を確認して CLI から個人領域に下書きを生成可能。確定・送付は要承認

### 6. `sales-inbound-response`

- User phrase example: `問い合わせが来たら見込み度と返信案を作って`
- Business outcome: インバウンド問い合わせを分類し、見込み度と返信下書きを作る
- Input sources: inquiry text, account context, solution hints
- First-run reasoning / setup questions: 見込み判定基準、返信トーン、提案してよい範囲
- Repeat-run behavior: profile に基づいて lead scoring と提案ドラフトを定型実行する
- Output artifacts: `lead-score.json`, `proposal-draft.md`, `reply-draft.md`
- Approval boundary: 外部送信と提案の最終化は要承認、既定は `draft-only`
- Existing pipeline-template: `knowledge/product/pipeline-templates/sales-inbound-lead-workflow.json`
- Implementation status: CLI でプロファイルを保存し、問い合わせを個人 Artifact から読み込んで判定・提案・返信の下書きを個人領域に生成可能。確定・送付は要承認。

### 7. `weekly-executive-digest`

- User phrase example: `毎週月曜に経営・PJダイジェストを作って`
- Business outcome: 経営・プロジェクトの要点を週次でまとめる
- Input sources: project updates, alerts, milestones, review notes
- First-run reasoning / setup questions: 重要指標、強調順、受け手別の粒度、非公開情報の扱い
- Repeat-run behavior: 毎週月曜に profile ベースで要約を生成し、同じフォーマットで配信準備する
- Output artifacts: `weekly-executive-digest.md`, `weekly-executive-risks.json`
- Approval boundary: 配信前の公開範囲確認は要承認、既定は `notify-only`
- Existing pipeline-template: `knowledge/product/pipeline-templates/weekly-executive-digest.json`
- Implementation status: CLI から個人 Artifact の入力を使い、ダイジェストとリスク確認用データを個人領域に生成可能。外部共有は別途承認

### 8. `aws-cost-estimate-from-vendor-docs`

- User phrase example: `このベンダー提案書と要件定義書を読んでAWS費用の見積りを出してください`
- Business outcome: ベンダーのシステム提案書・要件定義書から独立したAWS原価見積り(割引・サポート・為替シナリオ込み)をテナントブランドのHTMLとして作成する
- Input sources: vendor proposal PDF, requirements doc PDF, tenant design system
- First-run reasoning / setup questions: 正とするアーキテクチャ資料、外部接続有無の扱い、割引条件(EDP/Savings Plans)、サポートプラン/Shield Advancedの契約主体、為替レート前提、適用するテナントブランドテーマ、社外提示を想定するか(mission化・CUSTOMER_SIGNOFFゲート要否の判断材料)
- Repeat-run behavior: 保存済み profile の割引・サポート・為替前提を使って同じ構成の見積りを再生成する
- Output artifacts: `aws-cost-estimate.html`, `cost-buildup-summary.md`, `aws-workload.json`
- Approval boundary: `external_delivery` と `customer_signoff` は要承認、既定は `draft-only`
- Existing task-scenario: `knowledge/product/task-scenarios/aws-cost-estimate-from-vendor-docs.json`
- Implementation status: CLI から個人 Artifact 領域の資料を読み、費用の内訳を Markdown に保存可能。HTML には同じ内訳と前提を表示し、選択スコープで利用できるデザインを適用する。個人領域の AWS Price List Bulk API JSON を任意で入力し、SKU・リージョン・課金単位が一致するオンデマンド USD 単価を照合する。段階料金はゼロから上限なしまで連続する場合に、帯ごとの使用量で計算する。未確認の単価は見積りに算入せず、社外提示には別途承認が必要。

## 次の実装順

1. `TaskScenario` schema と example
2. `docs/SCENARIO_CATALOG.md` へのリンク追加
3. `pnpm task:list` の追加
4. `pnpm task:init` の追加
5. `pnpm task:run` の追加

# Marketing Workload Track

- Available: domain contract, risk policy, claim/review/approval binding, completion evidence evaluation.
- Available: local video package, publication review, and YouTube dry-run ADF templates.
- Available: customer policy, brand, design token, and marketing Mission seed templates.
- Next: governed production connectors for YouTube/CMS/social, ffprobe-based media inspection, PII/secret scanning, screenshots, analytics ingestion, and UI.

# Cross-tool Productivity Track

- Available: deterministic planning across calendar, meeting, email, document, presentation, browser, and connected-system domains.
- Available: effect classification (`read`, `draft`, `external_write`, `financial_commit`) with explicit missing-input and approval boundaries.
- Available: `pnpm kyberion task plan` for read-only previews and `pnpm kyberion task start` for governed Task Session creation.
- Available: `productivity-task-orchestration.json` dry-run template that emits a review package and receipt with no external effects or network access.
- Next: bind calendar mutation, meeting participation, email delivery, and browser checkout executors to authenticated approval records and effect payload hashes.
- Next: add customer-overlay defaults for preferred calendars, meeting providers, service bindings, document themes, and payment limits.
