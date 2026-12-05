---
title: 'Approval Gate Design: Store First, Surface as Renderer'
tags: [governance, approval, mission, gate, human-in-the-loop]
last_updated: 2026-12-05
---

# Approval Gate Design

人間承認を伴うゲートは、承認の保存・判定と、人間向けの表示・入力を分離する。新しい承認 UI を作るときは、先に共有 `approval-store` のリクエスト契約を作り、サーフェスはそのリクエストを描画する renderer として接続する。

## 原則

1. **Store first**: `mission_gate` などの承認リクエストを共有 approval-store に作成し、対象 payload のハッシュを記録する。サーフェス固有の承認ストアや決裁 API は追加しない。
2. **Surface is not authority**: HTML、ブラウザ状態、`data-decision`、ローカルの保存ファイルは表示・入力の一時表現であり、承認の正本ではない。決定は既存の approval-store の決定 API を通して保存する。
3. **Hash-bound approval**: 承認対象が変わったら同じ承認を再利用しない。ゲートは approval-store の決定と、現在の brief のハッシュが一致することを確認する。
4. **Explicit machine gate**: 承認ゲートは `command_succeeds` で strict な判定コマンドを実行する。コマンドは approval-store、ハッシュ、必要な認証強度を確認し、失敗時にミッションを進めない。
5. **Do not widen legacy behavior**: 既存の `reviewer_approved` や `human_override` の `humanConfirmed` 自動充足を、既存ゲート全体で一括変更しない。新しいゲートは command-based な証拠を選び、既存挙動の段階的な移行は別の変更として扱う。

## 自律ティア・プロファイル（HOTL）

intent ルールが `requires_approval` を要求しても、`autonomy-tier-policy.json` のアクティブ・プロファイルはそのルールに `auto` / `notify` / `approve` のティアを割り当て直せる（詳細は [autonomy-tier-profiles](./autonomy-tier-profiles.md)）。`notify` はゲート内で `finalDecision: human_only` のブロッキング・リクエストではなく、配信確認つきの **veto-window リクエスト**を作る — 窓が経過すればポリシー（`policy:veto-window`）自身が approved に決裁し、オペレーターの異議は窓内で拒否できる。`hard_gate`（秘匿・権限付与・vault・ガバナンス設定・dangerous fallback）とランタイム・フロア（injection 疑い・strict posture・mandatoryApproval・職務分離・payloadHash）はどのプロファイルよりも強い。プロファイルが何も言わなければ従来どおり人間承認であり、HITL を完全に戻す場合は `baseline` プロファイルを選択する。

呼び出し側の `requireApproval: true`（admission 済み全外部操作が固定で付ける）は「**ガバナンス済みリクエストが存在しなければならない**」の意味であり、veto-window リクエストはそれを満たす — したがって `notify` ティアは `requireApproval` 呼び出しにも適用される（`vcs-publish` ルールで `vcs:pr_create`/`vcs:pr_merge`/`vcs:push` がこの経路を取る）。リクエストを作らない `auto` 評決はその表明を満たせないため、`requireApproval` 下では人間ゲートのままである。真の人間必須フロア — charter の envelope 外と decision-rights エスカレーション — はプロファイルに関係なく veto 経路を塞ぐ。

**ゲートは評価器であり、決裁者ではない**（MSN-HOTL-TIERS の教訓）。`enforceApprovalGate` から `decideApprovalRequest` を呼ぶと、その決裁経路（held-effect ステアリング → mission-system → LLM プロバイダーの spawn 群）が `enforceApprovalGate` に到達する全システムロールの reachability に乗る — `role-assumption-reachability` ゲートが役割ごとの未解決 spawn サイトを監視しているのはこのためである。ゲートは評価（`allowed` / `pending` / `veto_window`）だけを返し、レコードの決裁は `tickVetoWindows` や人間など approval-store の choke point 経由の決裁者に委ねる。同じ理由で、approval-gate は approval-store 系の重いモジュールを直接 import しない — 値 import 一本でランタイム SCC（`module-boundaries` のベースライン24）に引き込まれるため、窓の計算やポリシー読み出しのような純粋部は軽量モジュール（`approval-veto.ts`、`autonomous-ops-policy.ts`）に分離してある。veto リクエストは `accountability` を持てない（veto + `human_only` はポリシー違反）ので、ペイロード束縛は `veto.payloadHash` / `veto.effectBinding` が担う — 通知した内容と違うペイロードは別のアナウンスであり、経過・人間承認を問わずそのリクエストの効力外である。**消費側も同じ束縛を読む必要がある**（MSN-VCS-PUBLISH-TIER の教訓）: ゲートの `bindingMismatch` と外部操作のコミット証明（`external-operation-proof.ts` の `currentApproval`）は veto レコードでは `accountability` ではなく `veto.*` を照合する。またゲートは決裁しないため、pending + 窓経過の veto レコードは approved 等価として受理される（正式決裁は `tickVetoWindows`/人間へ）。コミット証明の `recordHash` は決裁・配信で書き換わる揮発フィールドを除いた全レコードをハッシュし、`pending → approved` の落ち着きで proof が壊れず、`scope`/`revocation`/束縛の改変は依然検知する。

**パイプラインの suspend/resume も同じ二契約である**（同教訓の再発・MSN-VCS-PUBLISH-TIER のフォローアップ修正）。human-execution suspend は `execution_binding_hash` を持ち `pipeline-execution-{tenant}` チャネルの `human_only` リクエストに束縛されるが、外部操作 suspend は `approval_correlation_id` を持ち `external-operation` チャネルのリクエスト（veto または人間決裁）に束縛される — 後者を human-execution 契約で検証すると `targetStepId`/`executionBindingHash`/`accountability` が存在せず resume が永久に死ぬ。ゆえに: (1) `hasBoundExecutionAuthorization`/`requestHumanExecutionAuthorization`/`awaitHumanExecutionAuthorization` の `selected` 選択は `approval_correlation_id` のある suspend を外部操作として再ディスパッチに回し、外部ゲートに決裁済み・窓経過レコードを評価させる（未決済なら再 suspend）。(2) `runDelegatedExecution` は外部 admission ブロックの suspend を「副作用未実行が構造上確定している」として permit を `unknown` ではなく `issued` に戻す — それ以外の失敗は従来どおり `unknown` で reconciliation 必須。(3) `work-coordination-pipeline-continuation` はレコードの `requestedByContext.executionBindingHash` の有無で二契約を分岐し、外部操作レコードは `correlationId`/`requestedByContext.stepId`/scope で束縛し、resume 受理は `approved` または pending+窓経過。(4) `pipeline-execution-part-results` の resume 検証は suspend の `approval_correlation_id`（`external:*`）を期待 correlation として受理する。

**自動 resume・決裁フックも同じ二契約である**（同監査の継続指摘）。(5) `pipeline-approval-resume`（決裁トリガの自動 resume スイープ）の束縛検証は veto レコードでは `accountability.*` ではなく `veto.effectBinding`/`veto.payloadHash` を要求する — veto レコードは `accountability` を持てないため旧条件は永遠に `not_applicable` で、窓経過 settle しても手動 `--resume` しか残らなかった。(6) `schedulePipelineApprovalResume` の `applyResult` スタンプは `external-operation` チャネルのレコードをスキップする — resume 子プロセスの起動は apply ではなく、スタンプすると work-item continuation が「適用済み」として拒否し、commit 証明の `recordHash` も途中で変わる（`applyClaim`/`applyResult` は揮発フィールドに追加済み）。(7) pipeline 起点の外部リクエストは `requestScope` を run 自身のスコープから派生させる — scope 無しのレコードは resume/continuation のテナント束縛を全て通らない。同じ理由で、パイプライン内部の `await_decision`/エスカレーションリクエストも `opts.payloadScope`（journal snapshot の `payload_scope` と同一の宣言スコープ）を束縛する — ambient スコープは非public run では ALS 経由で一致するが、明示 `payloadScope` を持つ呼び出し元や public run では ambient と run スコープが分岐しうるため、宣言スコープを `RunStepsOptions.payloadScope` でスレッドする。

**時計と停止の不変条件**。(8) `markApprovalNotificationDelivered` の `deliveredAt` は `requestedAt` 未満を拒否する — 過去に遡った配信スタンプは窓全体を崩壊させる。未来のスタンプは `proceedsAt` を押し下げるだけなので受理する（悪用価値が無く、相手側時計のスキューも吸収できる）。(9) pending+窓経過の approved 等価受理（gate・commit 証明・両 resume 経路）は `isOperationsHalted` を尊重する — オペレータが全停止中に沈黙の同意がアクションへ転じてはならない（`tickVetoWindows` と同じ不変条件）。halt 中の elapsed レコードは bounded-pending のまま留まり、解除後に進行する。(10) `vetoExpiresAt` を過ぎた pending veto レコードは gate のマッチングでスキップし、新しい bounded リクエストを開く — gate が elapsed 受理・証明が expired 拒否で永久に分岐するデッドロックを防ぐ。

## Mission alignment への適用

`mission_controller create` は planned 状態のミッション容器を作るライフサイクル操作であり、承認そのものでも実行開始でもない。既存の `mission_controller start` は active 化する操作なので、この承認フローでは使わない。`ALIGNMENT_APPROVED` の `command_succeeds` ゲートが最初に成功したときだけ planned から active へ遷移する。ブラウザや UI から create/start を直接呼び出さない。

標準経路は次のとおり。

```text
mission brief
  -> approval-store request + payloadHash
  -> approved surface decision
  -> strict command_succeeds check
  -> first gate pass: planned -> active
```

この分離により、サーフェスを追加・交換しても、承認の監査記録とゲートの判定契約は共有のまま保てる。

## 認証強度（assurance）とパスキー

human_only の依頼は `accountability.min_assurance`（A0〜A3）を持ち、決定の `authMethod` から求めた強度と
比べる（`approval-assurance.ts`）。A3 は WebAuthn パスキー（`passkey`）だけが満たす。

- **A3 が既定の依頼**: dual-key の secret 操作（gate が `dual-key` 判定したもの）、`approval-policy.json`
  の rule に `min_assurance: "A3"` を持つもの（`secret-grant-access`、`auth-grant-authority`、
  `vault-direct-write`、`config-policy-update`）、project trust（`project-trust` チャネル）。
  チャネルの下限（`APPROVAL_CHANNEL_MIN_ASSURANCE`）は決定時に適用するので、HA-07 以前に作られた
  未決の project trust 依頼も A3 で判定する。
- **モード**: `approval-policy.json` の `assurance_mode`（出荷時 `warn`）。`KYBERION_APPROVAL_ASSURANCE=enforce`
  は締める方向にだけ効き、policy の `enforce` を緩めることはできない。policy が読めないときは `enforce`。
  - `warn`: 強度が足りない決定も通すが、audit に `assurance_shortfall` を記録し operator に通知する。
  - `enforce`: 拒否する。A3 の拒否メッセージはパスキーでの承認手順を示す。
  - どちらのモードでも、`authMethod` 無し・`local_admin_token`、agent 経路からの human_only 決定は拒否する（HA-02）。
- **移行（HA-08）**: 未決の依頼は決定時点の validator で判定する（`min_assurance` が無い旧レコードは A2）。
  さらに今の policy の下限も掛ける: gate の依頼は `accountability.policy_rule_id`（無い旧レコードは
  effect binding = intent id）で rule を引き、その `min_assurance` と `dual_key_confirmation`（= A3）の
  強い方を `min_assurance` と比べて高い方で判定する（`resolvePolicyAssuranceFloor`）。payload 条件は
  記録されないので、effect を挙げる rule はすべて数える（強い側に倒す）。policy が読めなければ A3。
  決定済みのレコードは再判定しない（`recheck` は強度を見直さない）。
- **パスキーで決める流れ**: Concierge の承認カード（`min_assurance` が A3）→
  `POST /api/approvals/{id}/passkey`（`options`、カードが表示した `presentedDigest` 必須。今の依頼と
  合わなければ拒否）が、依頼 id・決定・presented digest・期限・nonce を束ねた
  単回・120 秒のチャレンジを approval store の横（`passkey-challenges/`）に発行 → ブラウザで署名 →
  `verify` で rpID / origin、チャレンジ、期限、未使用、資格情報の持ち主、署名カウンタの前進を確認 →
  store が検証済みチャレンジを消費してから `authMethod: 'passkey'` で記録する。`passkey` を名乗るだけの
  決定は store が拒否する。member はサーバー側で viewer から解決し、body の identity は受け付けない。
- **パスキーの登録**: Concierge の 設定 › プロフィール › パスキー（`/api/me/passkeys`）。公開鍵だけを
  `knowledge/personal/members/{id}/passkeys.json` に保存する。rpID / origin は
  `KYBERION_OIDC_PUBLIC_BASE_URLS`（`concierge=`）/ `KYBERION_OIDC_PUBLIC_BASE_URL` から取り、loopback の
  peer（ソケットのアドレスで判定。`Host` ヘッダーは見ない）だけリクエストの origin を使う。
  staged workflow の後段承認（依頼が approved でも workflow の承認が残っている間）もパスキーで決められる。
- **登録ルール（パスキーそのものが A3 の鍵なので、登録・削除も守る）**:
  - 登録・削除（`options` / `verify` / `revoke` / `step_up_*`）は本人のブラウザ / OIDC セッション
    （`surfaceDecisionAuthMethod(principal, true) === 'surface_session'`）だけ。registry の bearer token、
    資格情報の無い loopback viewer、agent principal / agent 経路（HA-02 と同じ拒否）は 403。
  - 使えるパスキーが既にあるなら、追加・削除の前にそのパスキーでの step-up が要る。step-up チャレンジは
    目的（`enroll` / `revoke`）・member・対象・期限・nonce に束ね、単回・120 秒。削除の step-up は
    その資格情報 1 件にだけ効き、登録には使えない。step-up の検証（`step_up_verify`）は、ceremony を
    行ったブラウザにだけ単回のランダムな step-up token（256 bit）を返し、ファイルには sha256 だけを残す。
    登録の `options` / `verify` と `revoke` はその token を要求するので、同じ member の別セッション
    （盗まれたセッションなど）は他人の step-up を使えない。クライアントは token をメモリにだけ持つ。
  - step-up 無しで登録したパスキー（最初の 1 本など）は `usable_after` = 登録時刻 +
    `approval-policy.json` の `passkey_enrollment_cooldown_hours`（既定 24）まで A3 を満たさない。
    その間の承認は「いつから使えるか」を示して拒否し、設定画面にも表示する。盗まれたセッションが
    足したパスキーを本人が消せるよう、使えるパスキーが 1 本も無いときは step-up 無しで削除できる。
  - 登録・削除は audit chain（`passkey` / `register`・`revoke`、`steppedUp`・`usableAfter`・
    `wasCoolingDown`）に記録し、operator に `ops_alert` で通知する。通知本文は、既存のパスキーで確認
    したか、cooldown 中ならいつから使えるか、セッションだけの削除で cooldown 中の鍵を消したかを示す。
  - cooldown の下限は 1 時間（schema の `minimum: 1`、コードでも 1 未満は 1 に丸める）。
  - **残るリスク（bootstrap race）**: 使えるパスキーが 1 本も無い間は、最初に登録した人（本人か、
    セッションを盗んだ者か）が勝つ。step-up で防げない状態なので、cooldown（その間 A3 に使えない）と
    登録・削除の operator 通知、cooldown 中の鍵をセッションだけで消せることで緩和する。
  - パスキーファイルは personal 層（gitignore 済み、knowledge index は `.md` だけ、tenant ingest は
    members を読まない）に置き、`sovereign_concierge` が読み書きする。期限切れの approval チャレンジは
    日次の `approval-store-hygiene` パイプライン（`sweepExpiredPasskeyChallenges`）が掃除する。

## 職務分離（separation of duties）

依頼者が自分の依頼を承認できるかどうかは policy で選ぶ。設定は
`knowledge/product/governance/approval-policy.json` の `separation_of_duties.enabled`（既定 `false`）。

- **OFF（既定）**: 従来どおり。Kyberion は 1 人の operator で運用されることが多いため、依頼者本人の承認も通る。
- **ON・決定時**: approval-store の `decideApprovalRequest` が、承認（`approved`）の決定を次の場合に
  `[POLICY_VIOLATION] Separation of duties: …` で拒否する。拒否は監査台帳（`approval_decision` /
  `separation_of_duties`、`result: denied`）と、その channel の approval イベントログ
  （`separation_of_duties_refused`）に記録され、依頼は `pending` のまま残る。
  - 決定者が依頼者と同じ principal（`self_approval`）。
  - 依頼に依頼者の identity が記録されていない（`missing_requester`、fail closed）。
  - 決定者の identity が空、または surface の代替値（`missing_decider`）。代替値の一覧は
    `APPROVAL_PLACEHOLDER_DECIDERS`（`concierge`、`chronos-localadmin`、`sovereign-user` など）の 1 か所にある。
  - 決定者の identity を呼び出し側が自由文字列で渡す surface（`unverified_decider`）。決定に
    `deciderIdentitySource: 'caller_supplied'` を記録する surface は次の 2 つだけで、ON ではここから承認できない。
    - `libs/core/governance/approval-cowork-adapter.ts`（MCP の `kyberion.approval.decide`。決定者には
      サーバー束縛の MCP principal を記録し、引数 `decided_by` は監査の `caller_label` にだけ残す。
      principal はプロセス単位の束縛で、要求ごとに認証した identity ではないため、扱いは変わらない）
    - `libs/actuators/approval-actuator/src/approval-actuator-helpers.ts`（approval-actuator の `decide` op）
  - mission brief の承認ページ（`scripts/mission-alignment-gate/serve-brief.ts`）は、ページの token が
    所持しか証明しないため、決定者をページから受け取らない。CLI と同じ `resolveCliOperatorIdentity()`
    （下記の operator principal）でサーバー側が決め、ページで入力された名前は note に残すだけ。ON では
    このページからの承認をすべて拒否する（却下は通る）。token は所持しか証明せず、ローカルのどの process
    でもページを GET できるため、誰が承認したかを示せない。承認は Chronos か presence-studio、または端末の
    TTY チャレンジ（`pnpm kyberion approvals --approve <id>`）で行う。OFF では従来どおりで、agent の
    セッション内で起動したサーバーの決定は `caller_supplied`（agent の principal 付き）として記録する。
- **CLI の identity**: 端末（CLI と script）は 1 つの operator principal を使う
  （`libs/core/governance/cli-operator-principal.ts`）。この machine の owner member（chronos /
  presence-studio の loopback viewer と同じ member）を `user:<member_id>` として、CLI や script が依頼を
  開くときの `requestedBy` と、`pnpm kyberion approvals --approve`（`pnpm kyberion approve` も同じ）の
  `decidedBy` の両方に記録する。onboarding の表示名は `requestedByDisplayName` / `decidedByDisplayName`
  に別に残し、比較には使わない。
  - **owner の個人承認**: 個人スコープの依頼（`onboarding authority` の有効化など）は owner の個人パーティション
    （`personal/shared/owners/<hash>/`）にあり、通常の CLI プロセスからは見えない。`pnpm kyberion approvals`
    は正本 checkout（`inspectInstalledIdentity().source === 'local'`）で、`onboarding authority` と同じ
    ローカル authority principal と `withAuthenticatedPersonalApprovals` の範囲を開いて一覧・決定する
    （`scripts/lib/cli-personal-approvals.ts`）。開くのは可視性だけで、human_only の決定には同じ TTY
    チャレンジ（A2 `terminal_attested`）が要る。worktree は正本へ委ねるので開かない。
  - agent のセッション内（`KYBERION_AGENT_ID`、`KYBERION_NHI_ID`、`KYBERION_RUN_ORIGIN=agent`、または
    `CLAUDECODE` などの provider CLI の目印）で CLI が依頼を開くと、依頼者は `agent:<…>`
    （例 `agent:claude-code`）になる。そのため agent が開いた依頼を人が承認しても自己承認にはならない。
  - 検出した principal（agent のセッション、なければ owner member）は常に
    `requestedByContext.actorId` に記録する。明示の `--requested-by` は `requestedBy` になり、identity を
    1 つ足すだけで、検出した principal を置き換えない（`approvalRequesterIdentities` は両方を見る）。
    owner が `--requested-by agent:x` で依頼を開いて自分で承認しても、自己承認として拒否される。
  - 依頼者の解決は CLI の入口で行い（`scripts/lib/cli/cli-approval-requester.ts`、
    `scripts/lib/cli/cli-attestation-invoker.ts`）、library（mission の scope-approve と reconcile-work、
    provider attestation、project trust、plugin install、service recording）は解決済みの依頼者を引数で
    受け取る。依頼を実際に開くときだけ解決する（既存の依頼を再利用するとき、official plugin のように
    依頼が要らないときは解決しない）。
  - owner member が無いとき: OFF では従来の値（persona、component 名、表示名）を記録する。ON では依頼も
    承認も `[POLICY_VIOLATION] approval … blocked — … no stable operator identity` で止まり、
    `pnpm organization member ensure-owner`（owner member を作る。冪等）を案内する。代替値で記録はしない。
  - ON で、agent のセッション内から `--approve` すると止まる（agent が人の代わりに決めないため。セッション内
    では両者を区別できない）。自分の端末から実行する。却下は止めない。
  - ON で端末から承認するには、対話的な端末（stdin と stdout がともに TTY）で、依頼の要約と一緒に表示される
    使い捨てのコードを入力する必要がある（`scripts/lib/approval-cli-decision.ts`）。一致したときだけ承認し、
    決定に `decidedVia: 'cli_tty_challenge'` を記録する。省略するフラグは無い。TTY が無いときは、認証済みの
    surface（Chronos か presence-studio）を案内して拒否する。`pnpm kyberion approve`、
    `service_recording review --approve` も同じ helper を通る。OFF では従来どおりで、確認は求めない。
  - OFF で agent のセッション内から決定すると、`decidedBy` は owner のまま、`deciderIdentitySource:
'caller_supplied'` と `decidedInAgentSession`（agent の principal）を記録し、監査台帳にも残す。後で ON に
    すると、このレコードは `unverified_decider` として利用時に拒否される。
  - **ホストの許可ダイアログ（A2 `host_permission_prompt`、2026-12-03 owner 決定）**: Claude Code の
    セッション内で agent が `kyberion approvals --approve|--deny <id>` を実行すると、PreToolUse フック
    （`libs/core/provider/claude-code-hook.ts` → `approval-decision-prompt.ts`）が依頼の件名・内容・依頼者・
    提示ダイジェストを載せた `ask` を返し、ホスト自身の許可ダイアログを出す。モデルはこのダイアログに
    答えられない。ダイアログはコマンドを理由より目立たせて表示するため、フックは `updatedInput` で
    コマンドの説明（`decision:approval_host_prompt_title`）を件名に、コマンドの前に同じ内容のコメント行を
    置く（コマンド自体は変えない。文面は承認ストアから作り、agent が書いたものではない）。
    フックは出す前に監査チェーンへチケット（`approval_host_prompt`: request id、決定、
    提示ダイジェスト、ホストのセッション id、5 分の期限）を記録する（`libs/core/governance/approval-host-prompt.ts`）。
    人が「許可」したときだけコマンドが走り、CLI は同じ依頼・同じ決定・同じホストセッション
    （`CLAUDE_CODE_SESSION_ID`）・今の提示ダイジェストに一致する新しいチケットがあれば、owner member を
    `decidedBy` にして `authMethod: 'host_permission_prompt'`、`decidedVia: 'host_permission_dialog'` で
    決定する。store も申告を信じず、`settleHostPromptDecisionProof` でチケットを自分で確かめてから、
    agent の環境マーカーによる拒否を外す（route が解決した agent principal は外さない）。依頼は 1 回しか
    決められないので、チケットの再利用はできない。A2 なので human_only は決められるが、`min_assurance`
    が A3（passkey 必須）の依頼は Concierge のパスキーのまま。限界: フック・監査チェーン・store は agent と
    同じコンテナにあるため、フックを書き換えるなどの意図的な迂回は防げない（監査とトランスクリプトに残る）。
    端末アテステーションと同じ強度の位置づけ。
  - **Cursor でも同じ（`.cursor/hooks.json`）**: `beforeShellExecution` に `matcher`（`approvals … --approve|--deny`
    のコマンドだけ）と `failClosed: true` で `scripts/provider_hook_entry.mjs cursor beforeShellExecution` を登録する。
    フック（`libs/core/provider/cursor-hook.ts`）は同じチケットを `cursor:<conversation_id>` のセッション鍵で記録し、
    `permission: "ask"` と同じカード（`user_message`）を返す。CLI 側は `CURSOR_CONVERSATION_ID` から同じ鍵を作って
    照合する（Claude のセッション id と衝突しない）。許可リスト・自動実行・過去の許可・チャットの「はい」は
    チケットを作らないので決定にならない。Cursor の `beforeShellExecution` はコマンドを書き換えられないため、
    カードは `user_message` だけで出る（#1702 のコメント行は使えない）。matcher に合わないコマンドはフックを通らず
    チケットも無いので CLI は拒否し、matcher が外れてフックに届いた非承認コマンドは deny にする。
    未確認: Cursor が `ask` を自動実行モードでも必ず人に出すか、クラウドエージェントの Web・モバイルで応答画面が
    出るか、フックの `conversation_id` とシェルの `CURSOR_CONVERSATION_ID` が同じ値か（違えば CLI が拒否するだけ）。
    クラウドでは `.cursor/hooks.json` は開始時に読まれるので、追加後は新しいセッションが要る。
  - **受け入れの記録も同じダイアログ（2026-12-03 owner 決定）**: `kyberion done|goal … --decided-by user:<id>` は
    人の判定・受け入れ条件として記録されるため、agent のセッション内では agent が名前を書いただけでは足りない。
    Claude Code の PreToolUse フック（`libs/core/provider/acceptance-decision-prompt.ts`）がコマンドの語から
    ミッション・判定または条件・メモ・判断した人を読み取ってカードにし、文の正規形（語順と `--json` などの
    出力指定を除いたもの）のダイジェストをチケット（`acceptance_host_prompt`、5 分）として監査チェーンに記録して
    `ask` を返す。CLI（`scripts/cli/cli-acceptance.ts`）は agent のセッションで `--decided-by` があるとき、
    自分の argv から同じダイジェストを作り、同じホストセッションの新しい未使用チケットがあるときだけ人の名前で
    記録し、`acceptance_host_prompt_used` を残してチケットを使用済みにする。チケットが無ければ
    `[APPROVAL_HUMAN_PROOF_REQUIRED]` で拒否する（伝え聞いた判定として残すなら `--decided-by` を外す）。
    agent のセッション外（人の端末）では従来どおり。Cursor のフックは承認コマンドだけを matcher で受けるので、
    Cursor のセッションでは `--decided-by` は拒否される。
    会話から拾った候補（`acceptance_candidate`、`libs/core/governance/acceptance-candidate.ts`）を
    `--confirm-candidate <id>` で確定するときも同じ規則で、カードには候補の条件・判定を出す。
    `--decided-by relayed` は人を名指さないのでダイアログを出さない。確定は既定動作にならない
    （`--decided-by user:<id>` か `relayed` の明示が要る）。
  - この identity を使う依頼の作成元: `pnpm onboarding llm attest … --request-approval`（provider
    attestation）、`pnpm kyberion project-trust request`、`pnpm kyberion hooks trust`（external hooks）、
    `kyberion secret introduce`、mission の `scope-approve --request-approval` と `reconcile-work`、
    organization decision の `transition … --request-approval`、`entity_governance_cleanup` と
    `audit_mirror_reconcile` の `--request-approval`、`pnpm plugin:install`（third-party）、
    `service_recording capture` / `request-review`。
- **承認の取り消し（revoke）**: `pnpm kyberion approvals --revoke <id> [--reason "…"]`
  （`libs/core/governance/approval-revocation.ts`）は承認済みレコードを取り消し、以後の利用を拒否する。
  すでに起きた効果は元に戻らない。
  - status は `approved` のまま（決定があった事実は証跡として残る）で、`revocation`（誰が・いつ・理由）が
    付く。`evaluateApprovalUsability` は SoD の設定に関係なく取り消されたレコードを拒否するので、下記の
    すべての consumer で以後の効果にならない。再依頼の入口は取り消されたレコードを返さず、新しい依頼を開く。
    session cache の付与も消える。
  - 取り消せる人: 依頼者（自分の依頼の取り下げ。cancel と同じ）、承認した principal（自分の決定の
    取り下げ）、または local owner。owner の権限は呼び出し側が主張できず、`revokeApprovalAsLocalOwner` が
    member registry（loopback の owner member）からサーバー側で解決する。CLI は agent のセッションでなく
    owner member があるときにこれを使う。取り消しは権限を減らすだけなので、そのレコードに責任を持つ人なら
    誰でもよい、という承認の責任モデルに合わせた。surface の代替値は identity にならない。
  - 一度きりの効果（one-shot）: apply claim を取る consumer（`apply_claim`）に加えて、claim を取らない
    one-shot の consumer は効果の直前に `markApprovalConsumed` で消費を記録する。対象は
    `service_recording_promotion`（procedure の登録）、`organization_decision`（承認済み決定の保存）と
    `grant_standing`（常設許可の付与）。
    消費済みの承認は 2 回目の利用も revoke も拒否される（revoke は「すでに消費済み」と報告する）。
    apply claim と消費記録は同じ承認レコードのロックで直列化する。どちらかを記録した承認は、
    もう一方の経路でも使用済みとして拒否する。
    それ以外の claim を取らない consumer は、効果のたびに利用可否を確かめ直す（例: `pipeline_bound_approval`
    は run の再開のたびに確かめる）ので、revoke 以降の利用が拒否される。それ以前の利用は取り消せない。
  - 取り消せないもの: pending（cancel を使う）、rejected などの承認以外、claim 済み・適用済み・消費済み
    （一度きりの効果がすでに起きた）、steering の依頼（承認した時点で効果が始まる）。
  - 例外（常設の効果）: 常設許可（`grant_standing`）のように、消費したあとも使われ続ける効果は、その効果を
    取り消すときに `revokeStandingEffectApproval` で承認も取り消す。消費の記録（`consumption.consumer` と、
    効果が作ったものを指す `consumption.effectRef`）と一致する効果だけが対象。権限を減らすだけなので、
    識別できる principal（operator でも agent でも）が行え、取り消した者はそのまま記録される。
  - 監査: 監査台帳（`approval_decision` / `revoke`）と、その channel のイベントログ（`revoked`、消費は
    `consumed`）。
- **ON・利用時**: 承認済みレコードを効果に変える箇所は、次の consumer id で同じ判定をやり直す
  （`assertApprovalUsable` / `approvalUsabilityRefusal`、拒否は `use:<consumer id>` として監査）。OFF のときに
  記録された自己承認などは、ON にした後では効果にならない。一覧は
  `libs/core/governance/approval-sod-consumers.contract.test.ts` と一致させる。
  - 承認ゲートと store: `approval_gate`、`approval_gate_session_cache`、`apply_claim`
  - WorkItem effect ownership: `work_effect_release`（不確実な実行の保持解除。元の実行スコープに束縛した人間の承認が必須）、
  - DOT: `dot_release`、`dot_dispatch`、`dot_autonomy_promotion`（拒否時は昇格待ちを監査付きで取り消す）、
    `front_desk_execution`
  - mission と discussion: `mission_scope_approve`、`mission_reconcile_work`、`mission_task_supersede`、`mission_gate_pass`、`discussion_mission`
  - plugin と MCP: `plugin_view_action`、`plugin_activation`（plugin の有効化判定。監査なしで判定し、
    使えない承認は `pending_approval` にする）、`mcp_governed_tool`
  - pipeline: `pipeline_await_decision`、`pipeline_bound_approval`
  - その他の効果: `project_trust`、`secret_introduction`、`background_review_patch`、`peer_runtime_recovery`、
    `marketing_publication`、`held_action_apply`（held action は取り消され、依存する held action も取り消される。
    drain は他の held action を続ける）、`agent_prompt_approval`、`system_actuator_computer`、
    `approval_actuator_request_review`、`security_ledger_disposition`（外部資産台帳の見直し計画。相関 id が計画の
    digest と一致する承認だけを適用する）
  - script: `audit_mirror_reconcile`、`entity_governance_cleanup`、`mission_alignment_gate`、`video_production`（動画の原型画像・全編視聴の採用確認）、
    `mission_admission_activation`（実行直前のミッション受入承認）、
    `scoped_learning_publication`（スコープ付き SOP の認証済み内容承認）、
    `organization_decision`、`org_security_policy_write`（`scripts/org.ts`）、`installation_publication_role_migration`（installation catalog の明示的更新。exact preview digest と変更パスへ human approval を束縛し、canonical apply claim と結果を保存する）、`personal_workbench`
  - service recording: `service_recording_review`（`scripts/service/service_recording.ts` の review が承認を
    recording に書く前）、`service_recording_promotion`（promotion が review の承認を確かめる。
    `libs/core/service/service-recording-review-approval.ts`）
  - standing grant: `grant_standing`（外部とのデータ入出力を伴う capability の常設許可の付与。承認を 1 回だけ
    消費してから記録を書く。`libs/core/governance/grant-store.ts`）、`grant_extension`（同じ常設許可の
    有効期限の延長。grant id・直前の期限・延長日数に payloadHash で結び付いた承認を 1 回だけ消費し、
    `expires_at` だけを動かす。利用のたびに延長の連鎖ごと確かめ直す。同ファイル）
  - credential custody: `credential_custody`（テナントの `personal_owner` の設定・解除と、登録済みのテナント資格情報の値の差し替え。
    変更内容と値の fingerprint に payloadHash で結び付いた、持ち主本人またはテナントの owner の承認を 1 回だけ消費する。
    `libs/core/secret/credential-custody-approval.ts`）
- **利用できない承認の扱い**: 利用時の拒否メッセージは「この承認は再利用されない。新しい承認を依頼し、
  別の、サーバーが識別した principal に決定してもらう」と、分かる場合は再依頼の正確なコマンドを示す
  （held action の場合は held action 自体を依頼し直すよう示す）。承認済みで claim も適用もされていないレコードなら、
  以後の利用を止めるコマンド（`pnpm kyberion approvals --revoke <id>`）も示す。再依頼の入口（`enforceApprovalGate`、provider attestation の `--request-approval`、
  approval-actuator の `request_review`、mission の scope-approve と reconcile-work、project trust、
  background review、agent prompt）は、利用できない承認済みレコードを返さず、新しい依頼を開く。
  承認ゲートは、使える候補が残っていないときだけ（新しい依頼を開くときに）1 回監査する。
- 却下（`rejected`）は対象外。依頼者が自分の依頼を却下するのは取り下げにすぎない。
- **比較する identity**: 依頼側は `requestedBy`、`requestedByContext.actorId`、`source.agentId` のすべて。
  決定側は `decidedBy`（staged workflow では承認済みの各 stage の `approvedBy` も）。どちらも NFKC 正規化・
  前後空白除去・小文字化し、principal 種別の接頭辞（`user:` `human:` `operator:` `member:` `principal:`
  `agent:` `service:` `persona:` `actor:` `policy:`）を外してから比較する。`user:alice` と `alice` は同じ principal。
- **policy ファイルが無いとき・壊れているとき**: 承認の決定と、承認済みレコードの利用は、まず
  `approval-policy.json` を読んで SoD の設定を確かめる。
  - ファイルが無い（customer overlay も product 既定も無い。例: knowledge を持たない作業用 root）ときは、
    出荷時の既定（`separation_of_duties.enabled: false`）として扱い、debug ログを 1 行出す。既定は OFF なので、
    これで新しく許されることは無く、SoD OFF の振る舞いは変わらない。
  - ファイルはあるが読めない・schema に合わないときは、SoD を OFF にしているつもりでも、承認の決定と利用は
    `[POLICY_VIOLATION] approval decision blocked — approval-policy.json unreadable | next: fix <path> | evidence: <原因>`
    で止まる（fail closed）。却下は policy を読まないので通る。plugin の有効化判定だけは、例外を投げずに
    `pending_approval` に落とし、診断の警告をログに出す（plugin 一覧や読み込みが止まらないように）。
    DOT autonomy の昇格待ちは取り消さず、次の sweep で再試行する。
- **スコープ**: 設定は `approval-policy.json` 全体と同じく、有効な customer overlay
  （`knowledge/personal/stances/<slug>/policy/approval-policy.json`）がある場合はそれが product 既定を丸ごと置き換える。
  tenant・organization 単位の上書きはない（global 設定）。

### 限界

- **文字列 identity の一致で判定する。** 次の場合、同じ人でも検出できない（false negative）。
  - 同じ人を別の文字列で表す場合: メールアドレスと member id など。CLI と script、mission brief ページ、
    chronos の loopback は同じ `user:<member_id>` を記録するので、端末どうし・端末と chronos の間では
    検出できる。owner member の無い端末で OFF のときに記録した値（persona、表示名）は対象外。
  - NFKC で同一化されない見た目の似た文字（例: ラテン文字の `a` とキリル文字の `а`）。
  - 依頼を作った人間ではなく component 名を依頼者として記録する作成元
    （`<surface>_surface_steering`、`system-actuator`、`pipeline:<runId>` など）。
- **端末の判定は best effort で、セキュリティ境界ではない。** 端末は操作している人を認証できない。
  - agent のセッションの目印（`KYBERION_AGENT_ID` など、provider CLI の `CLAUDECODE` など。provider ごとの目印は `reasoning-providers/` の `cli.session_markers` で宣言する）は参考情報に
    すぎない環境変数で、agent は消せる（`env -u CLAUDECODE …`）。目印の無い agent の依頼は owner として
    記録され、人の承認は自己承認として拒否される（拒否側）。人が agent のセッションのシェルに打った依頼は
    agent の依頼として記録され、本人の承認が通る（false negative）。
  - ON の TTY チャレンジは、目印を消した agent が非対話で `--approve` するのを止めるが、擬似端末（PTY）を
    得た agent は表示されたコードを読んで入力できる。PTY は terminal-actuator に限らず、`script`、`expect`、
    `unbuffer`、シェルの coproc などで誰でも作れる。チャレンジは 120 秒で打ち切られ、何も記録しない。
  - 依頼者と別の人の承認を agent に対して確実にするには、認証済みの surface（Chronos か presence-studio。
    検証済みのセッションから `user:<member_id>` を記録する）で承認する。これが強い経路である。
- **service recording の review の依頼者。** review の依頼は `capture`（または `request-review`）を
  実行した principal が開く。依頼の無い recording を `review` すると、その場で review する人を依頼者として
  依頼を開くので、ON では本人の承認が拒否され、別の principal の承認が必要になる: 別の member が認証済みの
  surface（Chronos か presence-studio）で決定するか、他の人が開いた依頼なら対話的な端末で
  `service_recording review --approve` を実行してチャレンジに答える。依頼より前に書かれた review
  （`approval_request_id` が無い）は、ON では promotion で拒否され、拒否メッセージは同じ手順を示す。
- **依頼者が値を決められる誤一致（false positive）。** `requestedBy` などは依頼側が書くので、依頼者が承認者の
  identity を名乗ると、その承認者の承認が拒否される。拒否側に倒れるだけで承認が不正に通ることはないが、
  承認の妨害には使える。
- **policy の自動決定は設計上 SoD の対象外（人は関与しない）。** 次の 2 つは `decidedByType: 'service'`、
  `authenticated: false` で記録され、決定者の文字列が依頼者と違うので、ON でも分離の判定を通る。
  どちらも「別の人が承認した」ことは示さない。ON でも挙動は変えない。
  - **veto window（`policy:veto-window`、`approval-veto-window.ts`）。** policy で決めた設計である。
    autonomous-ops gate が `veto` と判定した操作だけが対象で、通知が人に届いたこと（surface の受領）を
    確認してから時計が動き、稼働時間内の沈黙だけを数える。届かなければ通常の人の決定に戻り、
    停止中（operations halt）は進まない。決めているのは operator が書いた autonomy policy で、
    依頼ごとの承認者ではない。
  - **secret introduction の自動承認（`policy:secret-introduction-local-low-risk`、
    `secret/secret-introduction.ts`）。** risk が `low` で、依頼の surface がローカル（`terminal` /
    `chronos` / `api`、または未指定）のときだけ、作成直後に自動承認する。値は承認後にその場で
    入力させ、承認 JSON には入らない。理由: ローカルの operator が自分の credential を登録する操作に、
    同じ人の 2 回目の確認を挟んでも分離にならないため。`--no-auto-approve`（Web は
    `autoApprove: false`）で通常の承認待ちになり、そのときは SoD が効く。
    ON では、人がその場にいて追加だけの変更であることが分かる場合に限る。次のどれかに当たる依頼は
    自動承認せず、通常の人の承認に回す（結果の `autoApproveWithheld` と ledger の
    `auto_approve_withheld` に理由が残る）。
    - 依頼者が agent（`requestedBy` か、検出した principal `requestedByContext.actorId` が `agent:*`）:
      `agent_requester`。`--requested-by` で別の名前を付けても検出した principal で判定する。
    - 値を対話的に入力しない（`--from-file`、TTY が無い、Web の API、値の入手方法の指定なし）:
      `non_interactive_value`。対話的とみなすのは CLI の hidden TTY prompt（`valueSource: 'interactive'`）だけ。
    - 既存の値がある状態での `rotate`（上書き）: `rotate_existing_value`。
      policy が読めないときは ON とみなす（fail closed）。OFF では従来どおり。
      注意: risk と自動承認の有無は依頼側が指定する（既定は `low` と自動承認あり）ので、
      これは依頼者の自己申告に基づく例外である。
- **対象外の承認経路。** approval-store を通らない独自の承認は設定の対象外（`service_recording review`
  は store を通るようにした）。
- 確実に分離するには、承認を依頼者とは別の認証済み member（chronos / presence-studio の `user:<member_id>`）が行う。

- `apple_shortcut_run`: tenant-bound, human-only, expiring exact shortcut name/input-digest approval; atomically consumed before OS launch, no automatic retry.
