# In-Session Subagent Architecture Design Proposal

## 1. 背景と目的 (Background and Purpose)

現在の Kyberion では、サブエージェントへタスクを委譲する際 (`delegateTask()`) に別のプロセス（CLIコマンドなど）を spawn するアプローチが主流となっています。しかし、この方式には以下の課題があります。

- **コンテキスト共有のオーバーヘッド**: 親エージェントが保持しているインメモリのコンテキストやファイル状態をファイルや標準入出力を経由して渡す必要があり、直感的な共有が難しい。
- **パフォーマンス・リソースの問題**: プロセス起動時のコールドスタートやコンテキスト再ロードによる遅延、メモリ消費量の増大。
- **非同期連携の複雑化**: プロセス間のライフサイクル管理やエラーハンドリングが複雑になる。

**In-Session アプローチの有効性**:
現在の実行セッション（In-Session）内でネイティブの Function Calling（例: Gemini CLIの `invoke_agent` ツールなど）を活用することで、プロセスオーバーヘッドを排除し、コンテキストの継承が容易になり、高速かつシームレスなタスク委譲が実現できます。

## 2. アーキテクチャ案 (Architecture Proposal)

新しく `InSessionReasoningBackend` (または `AgenticReasoningBackend`) を導入します。

### クラス構造イメージ

```typescript
class InSessionReasoningBackend implements ReasoningBackend {
  // 既存のメソッドの実装...

  async delegateTask(taskDef: TaskDefinition): Promise<TaskResult> {
    // タスク定義から invoke_agent 用のパラメータを構築
    const toolCallParams = {
      agent_name: taskDef.requiresDeepAnalysis ? 'codebase_investigator' : 'generalist',
      instruction: taskDef.prompt,
      // 必要なコンテキストやスコープを付与
    };

    // LLMネイティブの Function Calling (invoke_agent) を実行
    const result = await this.executeFunctionCall('invoke_agent', toolCallParams);

    return this.parseToolResult(result);
  }

  private async executeFunctionCall(toolName: string, params: any): Promise<any> {
    // Kyberionランタイムへのツールコール要求と結果待機を行うレイヤー
  }
}
```

`delegateTask()` メソッド内部で別プロセスを spawn するのではなく、LLM プロバイダが提供するツールコール（Function Calling）を直接発行し、サブエージェント（`generalist` や `codebase_investigator`）を In-Session で起動して結果を受け取ります。

## 3. 必要なKyberionコアの改修 (Required Core Modifications)

In-Session での委譲を成立させるため、Kyberion の標準ランタイム (`scripts/run_pipeline.ts` またはミッションコントローラ) に以下の改修が必要です。

- **ツールコールの中継・待機機構**:
  ランタイムはエージェントからの `invoke_agent` ツールコール要求をインターセプトし、親セッションをブロックさせつつサブエージェントを実行し、その結果（サマリ）をツールコールのレスポンスとして親セッションに返す仕組みが必要です。
- **状態・ヒストリの最適化 (Rollup)**:
  サブエージェントの実行過程（大量のログやコンテキスト消費）が親のヒストリを汚染しないよう、サブエージェントのやり取りを親エージェントのコンテキスト（セッションヒストリ）には「単一のサマリ結果」として効率的に記録・隠蔽する仕組みの導入。
- **セキュアI/Oとの統合**:
  In-Session サブエージェントがファイル操作を行う際も、例外なく `@agent/core/secure-io` を経由するようにランタイム側でコンテキストや権限を透過的に引き継ぐ実装。

## 4. 実装のハードル (Implementation Hurdles)

このアーキテクチャを実現する上で、以下の技術的な課題が予想されます。

- **プロバイダ間の Function Calling 抽象化**:
  Anthropic (Claude), Google (Gemini), OpenAI (Codex/GPT) などで Function Calling の API インターフェースや挙動が異なります。Kyberion として統一の `invoke_agent` インターフェースをどう定義し、各バックエンド SDK にマッピングするかの設計が困難です。
- **状態（Context Window）の消費とコンカレンシー管理**:
  同じプロセス内で複数のサブエージェントをパラレルに呼び出す場合、同じファイルリソースへの競合（Race Condition）を防ぐ制御機構や、共有メモリモデルの設計が必要です。
- **再帰的委譲の無限ループ対策**:
  In-Session サブエージェントがさらにサブエージェントを呼ぶ（ネストする）場合のリソース枯渇や無限ループを防ぐための、厳密な Depth 制約（呼び出し深さの制限）やガバナンス機構の実装が不可欠です。

## 5. タスク単位のモデル/エフォート割当方針

`MO-05_MODEL_EFFORT_ROUTING` の運用基準は、ここで定義する。実装時に `claude-sonnet-4` や `claude-haiku` のような文書上の担当モデル名が出てくる場合でも、Codex 経由で作業するときは対応する OpenAI 側モデルへ読み替えてよい。ただし、Anthropic を実際に使うセッションでは表記どおりに扱う。

| タスク特性                           | 既定 tier  | 既定 effort | 運用意図                           |
| ------------------------------------ | ---------- | ----------- | ---------------------------------- |
| mechanical / low risk / narrow scope | `small`    | `low`       | 機械的な横展開を安く速く回す       |
| standard implement / medium scope    | `standard` | `medium`    | ふつうの実装と軽い調整に使う       |
| plan / review / high stakes          | `large`    | `high`      | 設計判断・検証・レビューを厚く取る |

- Agent Runtime の既定は `KYBERION_TASK_MODEL_ROUTING=advisory`。自動配員で選ばれたモデルを実行し、タスクのヒントと実行実績を記録する。
- Agent Runtime で `KYBERION_TASK_MODEL_ROUTING=enforce` を指定すると、タスクのヒントを実行に適用する。固定指定との競合は実行前に報告する。
- CLI サブエージェントでは、役割・プロバイダー・スコープの制約を満たす自動候補をバックエンド選択に渡す。オペレーターの固定・優先モデル指定が優先される。
- `effort` は Anthropic backend では thinking budget に反映し、他 backend では無視してよい。
- 週次レビューでは `knowledge/product/pipeline-templates/weekly-review.json` の `summarize_task_model_routing` ステップが実行スコープ内の統計をメモリ上で集計し、ログに観測レコード数と役割・モデル階層別のグループ数を記録する。
- `pnpm kyberion reasoning stats --mission-id <ID> --json` で、試行ごとの予定モデル、プロバイダーが報告した実行モデル、時間・トークンの観測件数、およびそのミッションで参照できる役割別の成績を確認できる。時間やトークンの欠測は平均の分母から除く。試行 ID が記録されていれば `routing_attempt_id` で照合できる。実行と対応づけられない過去の発行記録は `issued_only` に数え、実行数と再実行平均の分母から除く。テナント未選択の集計は共有データに限る。個人階層の実行記録を確認するときは対象ミッションを選ぶ。
- 自動配員と次のタスクのモデル候補には、同じスコープと役割で得られた実績を使う。既定は評価 5 件、切替に必要なスコア差は 0.10。明示的な低リスクの初回実装では、新しい承認済みモデルも試せる。実績の出所、試行の条件、設定項目は [チーム編成の評価仕様](../../knowledge/product/architecture/mission-team-composition-model.md#evaluation-feedback) を参照。

## 6. ビジネス的価値（生成AI導入コンサルティングにおける強み）

この「In-Session Subagent」アーキテクチャは、Kyberion を活用した生成AI導入コンサルティング・ビジネスにおいて、他社（単なるプロンプトエンジニアリングやRAG構築企業）を圧倒するための決定的な強み（Moat）となります。

- **1. 「超高速・低遅延」な自律組織の提供**:
  CLIプロセスを毎回立ち上げる数十秒のコールドスタート・ペナルティが消失します。これにより、クライアントの環境で「数十人の専門AIエージェントが瞬時にブレインストーミングを行い、数秒で結論を出す」という、魔法のような超高速なタスク解決デモが可能になります。
- **2. 究極の「コンテキスト（暗黙知）の共有」**:
  同じプロセス（メモリ）内でエージェントを切り替えるため、親エージェントが読み込んだ膨大な社内資料や過去の対話履歴を、サブエージェント（例：コード監査役や法務確認役）がそのまま共有できます。これは人間の組織における「ツーカーの仲（阿吽の呼吸）」をAI組織で再現するものであり、極めて高い業務品質を保証します。
- **3. 「トークンコストの劇的削減」と「ROIの最大化」**:
  プロセスの分断による不要なコンテキストの再読み込み（毎回のシステムプロンプトや巨大なJSONの再送信）が不要になるため、APIのトークン消費量を劇的に抑えられます。「他社のAIソリューションより賢いのに、ランニングコストは半分以下」という、強力な営業上のバリュープロポジションを提示できます。
- **4. ベンダーロックインの回避と「最強の脳」への即時換装**:
  このIn-Sessionの仕組みがKyberion側で抽象化されていれば、クライアントは「今日はGemini 2.0、明日はClaude 3.5」といったように、その日の最先端モデルに、システムのインフラを一切変更せずに切り替えることができます。「常に世界最高のAIを、最速かつ最安で使い続けられるOS」として、永続的なコンサルティング契約の基盤となります。

## 7. 会話モデルの節 (A2A Conversation Models)

Kyberion におけるエージェント間（A2A）の通信モデルは、目的や文脈に応じて以下の3つの形態（ステート制御）に分類されます。

### 1. 単発 RPC (Single Request/Response)

- **概要**: 最も単純な1往復の問い合わせ形態。
- **特徴**: `conversation_id` を付与せずに送信されるため、会話ストアには記録されず、履歴の追跡や状態の復元も行われません。現行互換や冪等なクエリに適しています。

### 2. conversation_id 付き多ターン会話 (Multi-turn Conversation)

- **概要**: 連続する複数のコンテキストを持つ会話スレッド形態。
- **特徴**: `conversation_id` 付きで送信され、Turns（リクエスト/レスポンス）が `active/shared/runtime/a2a-conversations/<conversation_id>.jsonl` に記録されます。最大500ターンで自動ローテーションされ、30日間の TTL が適用されます。機密（Confidential/Personal）ミッションのコンテキスト下では、不要なテキスト漏洩を防ぐために履歴保存時にプロンプトや結果のテキストが自動的にマスク・オミットされます。

### 3. 復元会話 (Session Rehydration / Recovery)

- **概要**: クラッシュや再起動により、受信側エージェントのプロバイダセッション（インメモリ状態）が消失した際に、履歴から会話スレッドを復元する形態。
- **特徴**: A2A Bridge がセッション ID の不一致（現在の `sessionId` と会話履歴に記録されている直前の `provider_session_id` の不一致）を検出した場合、自動的に過去の最大10ターン分の会話履歴から復元プロンプト（Rehydration Prefix）を構築し、新規リクエストの先頭に付与します。
- **メタデータ・イベント通知**: 会話が復元されたことは、応答ペイロードのメタデータ (`metadata.rehydrated: true`) および supervisor events の `a2a_conversation_rehydrated` イベントとして明示され、呼び出し側や監査ログが状況を検知できるようになっています。
