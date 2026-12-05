---
title: 共有思考空間（Shared Thought Space）実装計画 (TS-C1〜B1)
kind: plan
status: completed
last_updated: 2026-12-04
tags:
  [
    improvement-plan,
    2026-12,
    thought-space,
    voice,
    multimodal,
    a2ui,
    presence-studio,
    customer-room,
  ]
importance: 8
---

# 共有思考空間（Shared Thought Space）実装計画 (TS-C1〜B1)

> **位置づけ**: 人間と AI が「話す × 指し示す × 構造化された視覚空間を共有する」非対称マルチモーダル・グラウンディング（Asymmetric Multimodal Grounding）を、Kyberion の既存音声対話・A2UI・ガバナンス基盤上に統合する設計および段階的実装計画。実装順は **C（共通基盤）→ A（社内オペレーター向け `presence-studio`）→ B（顧客向け `customer-room` 拡張）** とする。

---

## 0. 結論と対象範囲

1. **実施順序は C → A → B**。最初にプロバイダ中立・I/O レスな共通思考空間コア（`C`）を `@agent/shared-interaction` に定義し、次にフル能力の社内オペレーター面 `presence-studio`（`A`）で完成度を高め、最後に厳格なツールレス／テナント閉域制約を保ったまま `customer-room`（`B`）へ展開する。
2. **音声対話は二重対応とする（`ThoughtDialoguePort`）**。
   - **Adapter 1（Kyberion Native Realtime）**: `libs/shared-voice/src/realtime-voice-loop.ts` / `voice-hub` / Streaming STT / 個人声プロファイルを用い、Kyberion 自身の governed reasoning backend で完結するモード（テナント閉域・外部音声送信回避・既存ルール準拠に強い）。
   - **Adapter 2（External Realtime API）**: `presence/displays/customer-room/src/server/live-relay.ts` および `libs/shared-voice/src/gemini-live-client.ts` を汎用化した Gemini Live 等の全二重 WebSocket リレーモード（超低遅延・ネイティブ音声表現に強い）。
3. **「話す AI」と「考える・構造化する AI」の分離（Blackboard 連携）**。音声対話エージェントは低遅延応答に専念し、論点抽出・要約・ナレッジ検索・A2UI 図表生成は発話確定イベントを契機とする非同期バックグラウンドワーカーが担当し、結果を `ThoughtSpaceState` と会話コンテキスト注記（`injectBackgroundNote`）へ合流させる。
4. **視覚要素は `kyberion-base` A2UI を使う**。AI が動的に生成する比較表・フロー図・シーケンス図は生 HTML ではなく `ui:table` / `ui:flow` / `ui:sequence` / `ui:kv` / `ui:bar-chart` 等の検証済み A2UI として描画する。
5. **認知負荷対策（Noemia N=18 評価 B16/B17 の教訓）を最初から構造に組み込む**。Quiet Shelf 原則、レイアウト座標とピン状態の安定保持、発話バッチ更新のスロットリング、`calm` / `balanced` / `active` 集中モード切替をコア仕様に含める。

---

## 1. アーキテクチャ全体像

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Surfaces (UI)                                                           │
│  [A] presence-studio (/thought-space)   [B] customer-room (拡張モード)   │
│  ・3ペイン + 4ビュー(Board/Graph/Mindmap/Outline) + A2UI展開パネル       │
│  ・Hover(400ms) / Click-to-Pin (Deixis) / 音声・テキスト / 昇格アクション │
└───────────────────▲───────────────────────────────┬─────────────────────┘
                    │ SSE / WS (差分パッチ + 音声)    │ Deixis / Pin / 発話
┌───────────────────┴───────────────────────────────▼─────────────────────┐
│ [C] Shared Thought Space Core (@agent/shared-interaction + shared-ui)   │
│  1. ThoughtSpaceState / Reducer (不変条件・境界上限・レイアウト安定保持)   │
│  2. Deixis & Cognitive Load Guard (400ms dwell・Snapshot整形・Slot制御) │
│  3. ThoughtDialoguePort & SessionCoordinator (音声対話の統一契約)         │
│     ├─ Adapter 1: Kyberion Native (realtime-voice-loop + voice-hub/STT) │
│     └─ Adapter 2: External Realtime API (Gemini Live 等)                │
│  4. Background Orchestrator (非同期・発話しない専門ワーカー群)            │
│     ├─ Concept/Cluster Extractor / Running Summarizer                   │
│     ├─ Grounded Retriever (ViewerContext スコープ内ナレッジ/案件/Web)    │
│     └─ Visual Synthesizer (A2UI検証済みの ui:table / ui:flow 等生成)     │
└───────────────────────────────────────────────────┬─────────────────────┘
                    │ 昇格 (Surface A / B それぞれのガバナンス経由)
                    ▼
   Project → Track → Outcome → Mission / Decision / CustomerAgenda
```

---

## 2. 音声対話の統一境界（`ThoughtDialoguePort`）

既存の `libs/core/media/realtime-media-session.ts` のイベント語彙に整合させつつ、Thought Space 固有の Deixis 注入と背景注記合流を扱うポートを `libs/shared-interaction/src/thought-space/dialogue-port.ts` に定義する。

- **UI → Voice 入力**:
  - `sendAudioFrame(pcm)` / `sendTextTurn(text)` / `interrupt()`（barge-in）
  - `updateContextSnapshot(snapshot)`: 現在のホバー対象（`hover_target`）、ピン留めノード（`pinned_ids`）、要約、開いている視覚資料、Shelf 参照候補を即時またはデバウンス注入する。
  - `injectBackgroundNote(note)`: バックグラウンドワーカーが完了した調査結果・図表作成結果を次の応答ターンに織り込めるメモとして渡す。
- **Voice → Coordinator / UI 出力**:
  - `transcript_delta` / `transcript_final` / `assistant_text_delta` / `audio_output_delta` / `interrupted` / `turn_completed`
  - `highlight_cue { target_ids, reason, duration_ms? }`: AI が言及している論点ノードを発話と同期して強調表示する。
  - `open_artifact_cue { shelf_id?, artifact_id?, reason? }`: ユーザーが「これ見せて」等と指示した際に該当資料または図表を展開する。

| 項目             | Adapter 1: Kyberion Native                                                          | Adapter 2: External Realtime API                                                   |
| ---------------- | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 音声入出力・割込 | `realtime-voice-loop` / `VadTurnSegmenter` / `two_stage` barge-in / `voice-hub` TTS | ブラウザ PCM ↔ サーバ WS リレー ↔ Gemini Live 等（`interrupted` で再生キュー停止） |
| 推論エンジン     | Kyberion governed reasoning backend（テナントポリシー・ロール制御・閉域運用対応）   | Realtime API モデル（超低遅延・全二重音声）                                        |
| Deixis 注入      | ターン応答生成時のシステムコンテキストに `formatThoughtContextInstruction` を直結   | デバウンス付き `clientContent` / session instruction 更新として注入                |

---

## 3. 共有状態モデル・Deixis・情報過多（B16/B17）対策

### 3.1 永続化・データモデル（`knowledge/product/schemas/thought-space-state.schema.json`）

- 永続化先は `runtime-storage-layout` に従い `tier/tenant|shared` で分離する。
- 主要構成要素：
  - `scope`: `surface`（`presence-studio` | `customer-room`）、`tenant_slug`、`organization_id`、`project_id`、`track_id`、`outcome_id`、`agenda_id`
  - `running_summary`: 左ペイン上部に常駐する現在地点要約
  - `nodes[]` / `clusters[]` / `edges[]`: 4ビュー（`board` / `graph` / `mindmap` / `outline`）共通のグラフモデル
  - `shelf[]`: 参照候補の棚（`provenance_tier` に `KnowledgeTier` を必須保持）
  - `opened_artifacts[]`: 中央に展開中の A2UI・資料・メディア
  - `attention`: `hover_target`、`pinned_ids`、`active_view`、`attention_mode`（`calm` | `balanced` | `active`）
  - `background_tasks[]`: 下部ステータスバーに表示するワーカー稼働状況

### 3.2 Deixis と B16/B17 抑制ルール

1. **400ms Hover Dwell**: ポインタの通過ノイズで AI の注目先がブレないよう、400ms 以上の滞留で `hover_target` を確定し、クリックで `pinned_ids` に固定する。
2. **Quiet Shelf 原則**: `upsert_shelf_item` は常に `opened: false` で棚へ追加・更新する。中央キャンバスへの展開は明示的な `open_artifact` / `open_artifact_cue` のみに限定する。
3. **座標・ピン安定性**: `upsert_node` は既存ノードの `position` と `pinned` を上書きせず保持し、カードが画面上で勝手に飛び回ることを防ぐ。
4. **集中モード別のスロットリング**:
   - `calm`: 自動バックグラウンド更新停止・ユーザー明示要求（`userRequested: true`）のみ実行・自動 Shelf 追加禁止
   - `balanced`（既定）: 最短更新間隔 `4000ms`・1バッチ最大 `4` ノード
   - `active`: 最短更新間隔 `2000ms`・1バッチ最大 `6` ノード

---

## 4. Phase A: `presence-studio` 社内オペレーター向け Thought Space

- 既存の `ViewerContext`、認証境界、個人アバター（`/api/me/avatar`）、`voice-hub` と接続する。
- バックグラウンドワーカーは閲覧者の権限スコープ内で `knowledge/`、同一プロジェクトの `Track / Outcome / Decision / Artifact`、および許可された Web 検索結果を右 Shelf へ収集する。
- 会話中に構造化されたノード群から、ガバナンス付き昇格ドラフト（`Decision Record` / `Track・Outcome・Mission` 起票 / `CustomerDecisionAgenda` ドラフト）をワンクリックで生成し、Phase B へそのまま繋ぐ。

---

## 5. Phase B: `customer-room` 顧客ヒアリング拡張

- 既存 `customer-room` のアバターモードに共有思考空間ボードを統合する。
- **不変のセキュリティ境界**: 引き続き **toolless・テナント閉域・承認済み `CustomerDecisionAgenda` の範囲外へのアクセス禁止** を維持する。
- バックグラウンドワーカーは ①アジェンダ項目への発言整理・マッピング、②比較表・整理図（A2UI）の生成、③アジェンダに事前添付された許可資料のみ（`agenda_attachment`）の Shelf 表示に限定する。

---

## 6. 段階的実装タスクと検証ゲート

| ID      | Phase | スコープ                                                   | 主な成果物・状態                                                                             | 検証ゲート                                       |
| ------- | ----- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `TS-C1` | C-1   | コア契約・Reducer・Deixis・`ThoughtDialoguePort`・スキーマ | `libs/shared-interaction/src/thought-space/*`, `thought-space-state.schema.json` (**完了**)  | `vitest`, `tsc -b`, `run_checks --changed`       |
| `TS-C2` | C-2   | 音声アダプタ統一（Kyberion Native / Gemini Live）          | `libs/shared-voice/src/thought-space/*` へ `ThoughtDialoguePort` アダプタ追加 (**完了**)     | アダプタ契約テスト（割込・Deixis注入）           |
| `TS-C3` | C-3   | 共有キャンバス UI コンポーネント                           | `libs/shared-ui/vanilla/thought-space*`（4ビュー切替・Hover/Pin・Shelf・A2UI展開）(**完了**) | `libs/shared-ui` テスト・コントラスト/i18n検査   |
| `TS-A1` | A-1   | `presence-studio` Thought Space MVP                        | `/thought-space` ルート＋非同期ワーカー＋両音声モード切替 (**完了**)                         | 統合テスト・実機デモ                             |
| `TS-A2` | A-2   | Kyberion ライフサイクル昇格                                | `Outcome / Mission / Decision / CustomerAgenda` ドラフト生成 (**完了**)                      | Facade / Route 統合テスト                        |
| `TS-B1` | B-1   | `customer-room` 共有思考空間モード                         | アバターモード統合＋toolless 限定ワーカー＋Deixis 回答支援 (**完了**)                        | `routes.test.ts`, `role-assumption-reachability` |
