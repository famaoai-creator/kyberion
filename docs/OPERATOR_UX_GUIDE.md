# Operator UX Guide

Kyberion has a rich internal model, but the operator UX should still be easy to explain:

```text
Intent -> Plan -> State -> Result
```

The operator can always see the request, plan, result, and next action.

This guide explains how to operate Kyberion without forcing people to think in implementation details first.

> Setup and the first win live in [QUICKSTART](./QUICKSTART.md) (the single front door). Every command is listed in the generated [CLI Reference](./CLI_REFERENCE.md); task-oriented notes for the everyday ones are in the [Commands Guide](./user/COMMANDS_GUIDE.md).

Surface map: [`docs/SURFACES.md`](./SURFACES.md).

For enterprise role separation above the operator layer, also read:

- `knowledge/product/architecture/enterprise-operating-kernel.md`
- `knowledge/product/architecture/ceo-ux.md`
- `knowledge/product/architecture/management-control-plane.md`
- `knowledge/product/architecture/surface-responsibility-model.md`

## 1. The Core UX Contract

Every surface should make these four things visible:

- `Intent`
  - what the user asked for
- `Plan`
  - what Kyberion decided to do
- `State`
  - what is happening now
- `Result`
  - answer, artifact, approval, or next step

Internally, Kyberion may use:

- missions
- task sessions
- browser conversation sessions
- actuators
- ADF pipelines
- runtime supervision

Those are execution details behind the contract above.

Default operator phrasing should stay plain:

- `短い作業として進めます。`
  - when the request stays bounded and does not need mission governance
- `承認と記録が必要なためミッションとして進めます。`
  - when the request needs durable ownership, approval, or audit evidence
- `この文章は、文章種別 / レビュー目的 / 役割 / テナントを確認してから見ます。`
  - when the user asked for review and the source kind or reviewer context matters

For mission-backed work, the team composition artifact also carries a small governance block:

- `team_governance.lifecycle`
  - bounds on team size, turn budget, message budget, and wall-clock budget
  - shutdown and resume policy for handoff-safe operation
- `team_governance.composition`
  - which roles are required, optional, assigned, or still unfilled

This is what makes mission staffing explainable before delegation begins.

When resuming a mission, the operator should expect the controller to rebuild state from the journal first:

- `mission_controller resume <MISSION_ID>`
  - replays the orchestration journal to find the next event
  - logs `journal から再開: 次イベント=... / 回収タスク=... 件`
  - logs `lease 回収: requested=... / waiting=... / reissued=...`
  - keeps `LATEST_TASK.json` as a human-facing warning about the last intended physical action

The resume path is now mechanically driven. The warning remains as context, not as the primary recovery mechanism.

When Kyberion explains a complex capability, it should first show the
plain-language plan and expected result before expanding into technical detail.

## 2. Choosing A Surface

### Terminal

Use when you want:

- code changes
- tests and diffs
- close technical iteration
- direct debugging

### Slack

Use when you want:

- remote requests
- approvals in-thread
- short follow-ups
- result delivery back into the same thread

Slack is a governed ingress and delivery surface.
It is not the durable mission owner.

Slack threads should be read as incoming conversation turns, not as the operator's request by default.
If the speaker is someone other than the operator, Kyberion should preserve that speaker identity and keep the reply authority separate from the mission owner.

For a shared channel, declare it a `team` channel in `KYBERION_SURFACE_CHANNEL_MODES` (`tenant_slug`, `max_tier`, `approvers`). Kyberion then answers only when @mentioned or inside a thread it already joined, resolves each speaker to an organization member (`pnpm organization member link-identity <member-id> --slack <user-id>`), and lets only the channel's approvers decide approvals.

### Chronos Mirror

Use when you want:

- operator visibility
- runtime and mission state
- intervention points
- delivery inspection
- project, track, gate, and mission-seed control
- the Discussion Room (`/?section=discussion`): a facilitated multi-agent discussion, or a Dialogue Room goal card worked out with you, that ends in a decision brief and approval-gated WorkItems / mission start

Chronos is the control surface.
It explains and intervenes, but it does not replace the durable control plane.

### Concierge (秘書室)

Use when you want (as the CEO / sovereign):

- 本日のブリーフィング(何件の承認・依頼・成果・例外があるか)
- ご承認待ちの判断(承認する / 差し戻す)
- お届けした成果の受領・修正依頼・差し戻し
- 通常フローから外れた例外の確認
- 組織・プロジェクトの管理(`/management`)、資料の取込(`/ingest`)、設定(`/settings`: メンバー・SSO・通知・責任チャーター)

Mac で PDF を取り込むには、対象の組織またはプロジェクトを開き、Finder から
「資料の取込」に PDF を1件ドロップします。プレビューで取り込み先と抽出した本文の
冒頭を確認し、内容が合っていれば保存します。

The concierge is the executive secretary (`http://127.0.0.1:3050`,
`presence/displays/concierge`). It never shows execution machinery —
only decisions and outcomes, in polite language (Japanese or English by locale).
The rail's company switcher narrows 決める, settings and the conversation to the
selected tenant; it can only narrow what the server already allows the viewer to
see.

Connection rows let the owner review account token registration, approve it, and
then enter the required values. Registration is bound to that existing connection;
changing the selection clears pending token entry. Saving a personal token does
not share it with a company. Organization registration additionally requires an
explicitly configured provisioning broker. See the
[service integration guide](../knowledge/product/orchestration/service-integration-guide.md#register-a-token-for-an-existing-account)
for prerequisites, incomplete-save recovery and the remaining runtime limitations.

An organization connection can also be introduced by the tenant's own side: an
authenticated member with the `owner` role in that tenant can run the same
preview → request → status → apply steps through the concierge account
introduction API without a localadmin surface role. The value still travels only
in the apply request body, the binding's tenant is resolved server-side (a
caller can never nominate another tenant's connection), and a human approval on
the existing approval surface is still required before apply — proposer and
approver stay separate people.

The installed owner can also use `pnpm kyberion account preview`,
`pnpm kyberion account request`, `pnpm kyberion account status`, and
`pnpm kyberion account apply`.
Review metadata stays under the active personal profile; token entry is a hidden
terminal prompt available only after approval. There is no token argument, file or
environment input, and the command does not create or repair identity. Follow the
[terminal registration steps](../knowledge/product/orchestration/service-integration-guide.md#register-an-existing-account-from-the-terminal).

An explicitly owner-approved service allocation can allow a tenant task to use a
registered personal API-token account through the local broker. Ownership stays
personal; the current claim, allocation, connection and generation are checked on
use. Saving a token alone grants nothing. Personal claimed read-only token use additionally
requires exact owner consent. Use `account consent-request` and `account consent-apply`
with an existing authenticated agent workload token, then `account consent-revoke`
for local owner withdrawal. Human decisions stay on the existing approval surface.
See [personal consent CLI](../knowledge/product/orchestration/service-integration-guide.md#request-and-withdraw-personal-account-use-from-the-terminal).
GWS encrypted registration remains separate from runtime activation.

### Presence Studio

Use when you want:

- conversational interaction
- hands-free or voice interaction
- 会議の録音 → 自動議事録(「会議を記録」ボタン / `pnpm minutes:record --mission <ID>`、`--mission` 省略時は会議ミッションを自動作成)
- browser assistance
- live task detail and artifact access
- immediate project bootstrap context

Presence Studio is the companion workbench (相棒).

For hands-free dictation on macOS, use `system:voice_input_toggle` as the fallback when browser-based capture is unavailable or the focused app expects the OS dictation shortcut. That keeps the shortcut in the OS-control layer instead of mixing it into `voice-actuator`.

### Inspect task model routing and rate a result

`pnpm kyberion reasoning stats` shows routed work visible in the active scope. Select a mission to see its attempts alongside the model-and-role history available to the router. Add `--json` to match an individual `routing_attempt_id` to its planned, configured and provider-reported model IDs.

```sh
pnpm kyberion reasoning stats --mission-id <mission-id>
pnpm kyberion model feedback --mission-id <mission-id> --model-id <reported-model-id> --team-role <role> --rating 4 --dry-run
```

Preview the rating to check the destination, then remove `--dry-run` to record it. Ratings run from 1 (lowest) to 5 (highest). The default source is `user`. When role quality has enough observations for comparison, the router still checks model eligibility and the score improvement required by its policy.

The report counts each observed execution attempt, including retries. An issue-only record has no matched execution. A model is identified when its provider reports the model it served. Each mean shows its own sample count, and estimated token usage is counted separately. If the report is empty, check the displayed scope and the mission ID. The execution and quality sections can fill independently.

The role-quality heading names the history used for the comparison. A tenant-wide operator can see history for the selected tier and tenant. An organization, project or mission binding limits the report to the selected mission, and a task binding restricts it to the task. A session-bound report shows attempts only because outcome and rating journals do not record session IDs.

Select an active or archived mission with `--mission-id` to use its managed event streams. For a private archived mission, use `--json` to read the report on stdout. For file-based diagnostics, supply `--task-events` or `--supervisor-events` from a storage floor matching the active tier and tenant.

### Background Bridges

Use `pnpm env:bootstrap --manifest kyberion-toolchain` first when you want to confirm the local toolchain needed to build and run Kyberion from source. Then use `pnpm surfaces setup` when you want to confirm which credentials, CLI fallbacks, or host permissions are missing. After that, use `pnpm surfaces reconcile` when you want Kyberion to bring managed bridges and surfaces up to the manifest-defined state.

Use `pnpm service:setup` when you want the external service catalog to tell you which presets still need customer/personal connection files or authentication secrets. Use `pnpm reasoning:setup` when you want the reasoning backend decision to be explicit before `doctor` or `env:bootstrap` runs. The reasoning setup now distinguishes `claude-cli`, `anthropic`, `codex-cli`, `gemini-cli`, `nemotron-api`, `local`, and `stub`, so OpenAI-compatible Nemotron endpoints are visible before bootstrap chooses a backend.

Use `pnpm kyberion setup report` when you want a consolidated readiness view across surfaces, services, reasoning, and doctor without checking each domain one by one.

Kyberion doctor is **`pnpm kyberion doctor`** (`pnpm run doctor` is equivalent). Bare `pnpm doctor` is pnpm's own diagnostic (registry/cache) and does not run Kyberion's readiness checks.

`pnpm run doctor` includes the baseline runtime and reasoning backend manifest checks; use it when you want the consolidated readiness view rather than a domain-specific setup report.

`pnpm run doctor` also reports the pipeline schedule registry maintained by Chronos. For the volatile memory layer, expect these scheduled entries after `node dist/scripts/chronos/chronos_daemon.js` has started at least once:

| Schedule                |          Cadence | Purpose                                                                                                                        |
| ----------------------- | ---------------: | ------------------------------------------------------------------------------------------------------------------------------ |
| `volatile-gc-daily`     |  Daily 04:00 JST | Expire and roll over volatile working-memory faces.                                                                            |
| `storage-janitor-daily` |  Daily 04:30 JST | Run governed TTL cleanup for tmp, logs, storage floors, legacy data-vault leftovers, and runtime retention directories.        |
| `volatile-index-daily`  |  Daily 05:00 JST | Rebuild the volatile knowledge index.                                                                                          |
| `daily-routine`         |  Daily 06:00 JST | Open daily journal/TODO and roll over pending items.                                                                           |
| `weekly-review`         | Monday 07:00 JST | Open weekly review, nominate promotion candidates, summarize task-model routing stats, and summarize queued memory candidates. |

Typical managed entries include:

- `slack-bridge`
- `imessage-bridge`
- `discord-bridge`
- `telegram-bridge`
- `chronos-mirror-v2`
- `concierge`
- `presence-studio`
- `computer-surface`
- `voice-hub`
- `nexus-daemon`
- `terminal-bridge`

`slack-bridge`, `telegram-bridge`, `discord-bridge` and `imessage-bridge` ship disabled (`enabled:false`) so a fresh `reconcile` never starts a credential-dependent gateway; turn one on with `pnpm surfaces enable --surface <id>`. `operator-surface`, `personal-pads`, `event-intake-surface` and `terminal-hud` are likewise started manually.

Typical service presets include:

- `google-workspace`
- `github`
- `slack`
- `notion`
- `jira`

### Memory promotion review

The promotion queue is a review lane, not an automatic publish queue. Use the
candidate review before approving anything:

```bash
node --import ./scripts/ts-loader.mjs scripts/mission_controller.ts memory-queue queued
node --import ./scripts/ts-loader.mjs scripts/mission_controller.ts memory-review <CANDIDATE_ID>
```

`memory-review` shows the proposed knowledge, target path, tier and tenant
scope, evidence presence, audit status, and physical duplicate count.
`memory-approve` is blocked while any of those checks has a blocker. Approval
only changes the candidate to `approved`; `memory-promote` is the separate
operation that writes governed knowledge. Resolve every `HOLD` before using
`memory-promote-pending`.

When a candidate has duplicate physical records, `memory-reject` also stops by
default. After confirming the same candidate and tenant scope, use
`memory-reject <CANDIDATE_ID> --tenant-slug <SLUG> --all-duplicates` to reject
all matching records together; approval and promotion never bypass the
duplicate blocker.

Use `pnpm surfaces setup` to inspect auth readiness, `pnpm surfaces status` to inspect state, and `pnpm surfaces start -- --surface <surface-id>` or `pnpm surfaces stop -- --surface <surface-id>` for a specific managed surface.

Use `pnpm surfaces repair -- --surface <surface-id>` when a surface is tracked but unhealthy or stale and you want Kyberion to restart it without doing a full reconcile.

### Voice Onboarding

Use this when you want to register a new operator voice profile before meeting work:

1. Run `pnpm meeting:preflight`.
   - If it fails, fix the reported browser, BlackHole, mlx-audio, voice-consent, or reasoning backend gap first.
2. Dry-run the onboarding flow with `pnpm pipeline --input knowledge/product/pipeline-templates/voice-onboarding.json --context '{"dry_run":true}'`.
   - If dry-run fails, rerun `pnpm meeting:preflight` and inspect the failing step output.
3. Run the real onboarding flow with `pnpm pipeline --input knowledge/product/pipeline-templates/voice-onboarding.json --context '{"mission_id":"MSN-...","operator_handle":"<handle>"}'`.
   - The pipeline records three samples, registers the profile, renders a trial clip to `active/shared/tmp/voice-onboarding-check.wav`, and registers voice consent for the active mission.
4. Verify the result with `pnpm meeting:consent status --mission MSN-...`.
   - If consent is missing, rerun the onboarding pipeline with the correct mission ID.

### 会議→価値提供 実行手順

1. 事前前提をまとめて確認する。

```bash
pnpm meeting:preflight
```

失敗したら `pnpm kyberion doctor --runtime meeting --mission MSN-...` を先に実行し、表示された `fix` を直してからやり直す。

2. 初回だけ voice profile と consent をまとめて作る。

```bash
pnpm pipeline --input knowledge/product/pipeline-templates/voice-onboarding.json --context '{"mission_id":"MSN-...","operator_handle":"<handle>"}'
```

失敗したら `pnpm meeting:preflight` を再実行し、`pnpm meeting:consent status --mission MSN-...` で consent が有効か確認する。

3. 会議ミッションを作る。

```bash
pnpm mission create MSN-... --mission-type meeting_facilitation --tenant-slug <slug> --persona <handle>
```

失敗したら `--tenant-slug` の形式と `pnpm mission create --help` の引数を確認し、テナント境界を直してからやり直す。

4. 会議に参加する。

```bash
pnpm meeting:participate \
  --mission MSN-... \
  --meeting-url "https://meet.google.com/..." \
  --platform meet \
  --display-name "Kyberion (operator delegate)"
```

失敗したら `pnpm kyberion doctor --runtime meeting --mission MSN-...` を再実行し、ブラウザ・音声・consent の欠落を先に解消する。

5. 会議後フォローアップで議事録と action items を作る。

```bash
pnpm pipeline --input knowledge/product/pipeline-templates/meeting-followup.json --context '{"mission_id":"MSN-...","transcript_path":"<meeting:participate の完了ログで出た transcript_path>","attendees":[{"name":"Alice"},{"name":"Bob"},{"name":"Operator"}],"operator_label":"Operator","language":"ja"}'
```

失敗したら transcript の実パスと reasoning backend を見直し、必要なら `pnpm meeting:preflight` からやり直す。

6. customer 提供まで finish する。

```bash
KYBERION_STANCE=<slug> pnpm mission finish MSN-...
```

失敗したら `KYBERION_STANCE` と `--tenant-slug` を一致させ、`knowledge/personal/stances/<slug>/` が存在することを確認してから finish を再実行する。

For Google Workspace email and Meet work:

- `pnpm email:workflow status`
  - check the shared Gmail auth status from CLI
- `pnpm email:workflow draft --triage-file active/shared/tmp/email-inbox-triage.md`
  - generate a reply draft from CLI using the same shared core as Web
- `pnpm email:workflow deliver --draft-mode --body-file <path>`
  - create a Gmail draft from CLI without sending
- `gws auth login --services gmail --readonly`
  - use for inbox triage and read-only inspection
- `gws auth login --services gmail`
  - use for reply draft creation and send actions
- If `gws auth login` reports `No OAuth client configured`, provide one of:
  - `~/.config/gws/client_secret.json`
  - `GOOGLE_WORKSPACE_CLI_CLIENT_ID` and `GOOGLE_WORKSPACE_CLI_CLIENT_SECRET`
  - `gws auth setup --project <gcp-project-id> --login` when `gcloud` is available
- `gws auth status`
  - confirm the credential state before sending mail
- `gws meet spaces create --json '<payload>'`
  - create a Google Meet space with the authenticated Google account
- `gws schema meet.spaces.create`
  - inspect the exact request shape before creating a Meet space
- `pnpm kyberion gws meet-create --json '{}'`
  - Kyberion wrapper for creating a Google Meet space from the terminal

### Email Triage Quick Start

Use this when you want the shortest path from inbox triage to a sent reply.

#### Web

1. Open Presence Studio.
2. Check `Gmail auth status`.
3. Use `Create Reply Draft` to generate the reply text.
4. Review it in `Send Approved Email` and send only after confirmation.

#### CLI

1. Run `pnpm kyberion email status`.
2. Run `pnpm kyberion email draft --triage-file active/shared/tmp/email-inbox-triage.md`.
3. Inspect the latest output with `pnpm kyberion email latest-draft`.
4. Create a Gmail draft with `pnpm kyberion email deliver --draft-mode --body-file <path>`.
5. Add `--approved` only when you really want to send it.

#### Notes

- Shared logic lives in `libs/core/integrations/email-workflow.ts`.
- Web and CLI both use the same email workflow core.
- Sending should always happen after a visible confirmation step.

The lifecycle details live in [`knowledge/product/architecture/runtime-surface-lifecycle-model.md`](../knowledge/product/architecture/runtime-surface-lifecycle-model.md).

### CEO UX

Use when you want:

- leadership-level request intake
- approval review
- latest strategic outcomes
- major exception visibility

## 3. What The User Says vs What Kyberion Does

Examples:

- `このPDFをパワポにして`
  - Kyberion resolves this to a document-generation path
- `日経新聞を開いて`
  - Kyberion resolves this to browser navigation
- `voice-hub の状態を見て`
  - Kyberion resolves this to a service inspection path
- `今週の進捗レポートを作って`
  - Kyberion resolves this to a task session or mission-backed document flow
- `この文章をレビューして`
  - Kyberion first identifies the data type, review purpose, reviewer role, and tenant context, then asks only the missing review questions before it proceeds
- `Teamsで開催されるオンラインミーティングに私の代わりに参加して無事成功させる`
  - Kyberion resolves this to `meeting-operations`, then asks for the meeting URL, role boundary, and purpose if they are missing
- `スケジュールを調整して`
  - Kyberion resolves this to `schedule-coordination`, then asks for the schedule scope, date range, fixed constraints, and calendar-action boundary if they are missing
  - If the adjustment is for a live meeting, Kyberion may hand off from `schedule-coordination` to `meeting-operations` once the meeting-specific authority boundary matters

The user should ask for outcomes.
Kyberion should choose the machinery.

### How To Form A Good Request

Use a short outcome-first request and add only the variables that affect the result.

Recommended structure:

```text
Goal + Context + Constraints + Approval Boundary
```

Examples:

- `6/6-6/8で沖縄に行くのでおすすめのホテルを探して。予算は1泊2万円前後、那覇か北谷を優先。`
- `今夜のレストランを予約したい。2名で、静かな店を優先。予約前に候補を3件まで絞って。`
- `この要件定義を説明する資料を作って。役員向け、10枚前後、厳しめのトーンで。`
- `voice-hub の状態を見て。異常があれば要点だけ教えて。`
- `Teamsで開催されるオンラインミーティングに私の代わりに参加して無事成功させる。会議URLはこれで、私の役割はファシリテータ。`
- `スケジュールを調整して。誰の予定かは私のカレンダーで、変更は提案までにして。`
- `会議の日程を調整して。参加者調整が必要なら meeting-operations に切り替えて。`
  - Kyberion resolves this to `schedule-coordination` first, then asks one extra boundary question if the request is really about a live meeting: is this only a calendar edit, or should it be handed to `meeting-operations`?

If the task is booking, presentation, narrated video, meeting operations, purchase, renewal, or another structured workflow, Kyberion should first produce an execution brief and ask only the questions that change the outcome.

If you already know you want Kyberion to act with assumptions, say so explicitly:

- `不足があれば先に聞いて`
- `不明点は合理的に仮定して進めて`
- `予約や決済の直前で止めて`

## 4. How To Explain The Backend Model

When you do need to explain the internal model, use this hierarchy:

### Direct reply

For lightweight questions.

Examples:

- weather
- location
- knowledge lookup
- simple system status

### Task session

For conversational work that still needs structure and progress.

Examples:

- generate a PowerPoint
- generate a report
- inspect a service
- capture a photo
- interactive browser work

### Mission

For larger durable work that needs evidence, validation, ownership, or distillation.

Examples:

- engineering implementation
- multi-step delivery
- cross-agent work
- auditable workflows
- team assembly with lifecycle guardrails

For distillation and other structured reasoning tasks, see:

- [`knowledge/product/governance/wisdom-policy-guide.md`](../knowledge/product/governance/wisdom-policy-guide.md)

Those flows are policy-driven. The operator should not need to pick a specific CLI provider when `distill-policy.json` already defines the profile and adapter.

## 5. Chronos Mental Model

Chronos is easiest to understand as a control tower.

It helps answer:

1. What did the user ask for?
2. What plan is running?
3. What is blocked or waiting?
4. What needs approval or intervention?
5. What artifact or result came out?

Chronos is not a general chat app and not a raw process monitor.

## 6. Presence Studio Mental Model

Presence Studio should feel like the conversational front desk.

It is responsible for:

- receiving live human intent
- keeping the conversation smooth
- surfacing short plans
- showing active browser and task detail
- returning artifacts and results

It should not force the user to manually think in:

- task IDs
- pipeline steps
- runtime names

Those may be inspectable, but they should not be the default conversation burden.

## 7. Directory Model

The most useful directory model for operators is by purpose.

| Path                      | Purpose                                           |
| ------------------------- | ------------------------------------------------- |
| `knowledge/personal/`     | private local identity, tokens, preferences       |
| `knowledge/confidential/` | sensitive org knowledge                           |
| `knowledge/public/`       | shared reusable knowledge and governance          |
| `active/missions/`        | mission-specific durable state                    |
| `active/shared/`          | shared runtime state, logs, tmp artifacts, queues |
| `libs/actuators/`         | execution capabilities                            |
| `scripts/`                | control-plane and operational entry points        |
| `satellites/`             | external bridges such as Slack                    |
| `presence/displays/`      | control and conversational displays               |

Practical rules:

- connection material goes in the active private overlay: `knowledge/personal/stances/{slug}/connections/` when `KYBERION_STANCE` is set, otherwise `knowledge/personal/connections/`
- durable mission evidence goes in `active/missions/`
- shared logs and tmp artifacts go in `active/shared/`
- reusable policies, schemas, and procedures belong in `knowledge/public/`

## 8. Daily Commands

### Setup and health

```bash
pnpm install
pnpm build
pnpm onboarding
pnpm kyberion doctor
pnpm capabilities
pnpm dashboard -- --once --focus onboarding
```

### Asset scope inspection(資産スコープの確認)

保存先の管理者・tier・配置状態と、現在の読取ポリシーを確認する。

```bash
pnpm scope inspect knowledge/product/governance/store-catalog.json
pnpm kyberion scope inspect knowledge/product/governance/store-catalog.json --json
```

これは Scope 設定を変更しない診断である。`decision` は既存の読取ポリシー判定であり、
実際のファイル I/O や sensitive-path mediation の許可を保証しない。ファイルの存在は
未判定、内容は非表示となる。信頼された比較用 ceiling は作らず、解決結果は
`address_only` として表示する。legacy 配置の管理者が未確定なら未解決のまま示す。
拒否も正常な診断結果(exit 0)で、引数不正は exit 2。`--tenant` / `--tier` などで
この診断の権限を変えることはできない。既存 inspector の physical-alias 検査は継続する。

### Organization operating model(組織・目標・サービスの登録)

まず対象の tenant と tier で組織を一覧し、表示された `organization_id` を選ぶ。
`pnpm organization show/status/reconcile` は `pnpm scope` の tier・tenant を
読み取りの既定値に使う。組織は `--organization-id` または `pnpm scope use` で
明示する。`status` の通常表示は運用要点、`--json` は全投影を返す。
汎用の organization profile は運用中の組織を表さない。

```bash
KYBERION_BASE_ROLE=sovereign pnpm organization list --tier confidential --tenant-slug <slug> --json
pnpm scope use --tier confidential --tenant <slug> --organization <id>
KYBERION_BASE_ROLE=sovereign pnpm organization init --organization-id <id> --name <名前> --tier confidential --tenant-slug <slug> --purpose "<目的>" --dry-run   # まず dry-run
KYBERION_BASE_ROLE=sovereign pnpm organization objective add --organization-id <id> --tier confidential --tenant-slug <slug> --objective-id obj-1 --title "<目標>" --apply
KYBERION_BASE_ROLE=sovereign pnpm organization domain add / service add / operation add ...   # 詳細は pnpm organization --help
KYBERION_BASE_ROLE=sovereign pnpm organization project attach --organization-id <id> --project-id PRJ-XXXX --tier confidential --tenant-slug <slug> --apply
KYBERION_BASE_ROLE=sovereign pnpm organization status --organization-id <id> --tier confidential --tenant-slug <slug>
KYBERION_BASE_ROLE=sovereign pnpm organization reconcile --organization-id <id> --tier confidential --tenant-slug <slug> --dry-run --json
```

組織 state(`active/organizations/`)は必ずこの facade 経由で作成・変更する
(JSON 手編集は不変条件違反)。各 authoring コマンドは `--dry-run` で保存前の
レコードを確認でき、`--apply` で保存する。confidential tier は `--tenant-slug`
必須。読み書きとも authority ゲートがあるため `KYBERION_BASE_ROLE=sovereign` で
実行する。role/authority の authoring は `pnpm organization role ...` から実行する。
`services_without_state` はサービスの状態観測が未登録であることを示す。
健全性を測定できるまで `healthy` として埋めず、観測元・更新時刻・確信度を
確認してから `service state set` を使う。開発中かどうかは紐付いた Project の
`current_phase` と更新時刻で確認する。開発フェーズとサービス健全性は別の状態であり、
`status` は両方を表示する。
実行手順がまだ固まっていない反復業務は `operation add --execution-kind runbook
--execution-ref <同じ scope の knowledge 文書>` で登録する。`operation` は手順と
責任・証拠・承認境界を表し、この登録だけでは作業を自動実行しない。対象 project の
mission/task で実作業を進め、結果の証拠ができたら `organization operation run record
--operation-id <id> --run-id <id> --run-status succeeded --result-summary <text>
--evidence-ref <実在する参照> --apply` で run と最新状態を残す。`status` の
`no run recorded` は未実行を示す。手順と証拠が安定してから pipeline への昇格を検討する。

### Mission hygiene(未開始ミッションの整理)

```bash
pnpm mission hygiene            # planned 滞留の一覧+ミッション別の推奨コマンド
pnpm mission hygiene --notify   # 要対応分を ops alert + inbox に通知
```

`planned` は「作成済み・未開始」の正規状態(start か gate 通過で active 化)。
hygiene は滞留理由を分類する: design_missing(タスク未展開)/
ready_not_started(タスクあり・未ディスパッチ)/ awaiting_gate(gate 未通過)。
状態は一切変更しない — 開始(start / dispatch-workitems)か整理(cancel)は
常にオペレーターの判断。`pnpm kyberion doctor` にも滞留サマリが1行出る。

### Virtual Office(エージェント稼働の可視化)

```bash
pnpm office                 # 自己完結 HTML を生成(active/shared/exports/virtual-office/office.html)
pnpm office -- --watch 30   # 30秒ごとに再生成(ページは自動リロード)
```

オフィスメタファーの統計ダッシュボード: 部屋=ミッション(進捗バー+デスクの
エージェントチップ)、休憩室=待機エージェント、応接=商談、掲示板=アラート/
改善提案キュー、統計翼=agent×role 成功率(retrospective 実績)・タスク状態分布。
すべてディスク上の実データから決定論的に描画(LLM 不使用)。

### Customer engagement (deals)

```bash
pnpm kyberion deals                          # 商談一覧(全テナント、stage 付き)
pnpm kyberion deals --requirements DEAL-XXXX # 要件ヒアリングで収集済みの構造化ドラフト
pnpm kyberion deals --ingest-audio DEAL-XXXX --audio 録音.aiff # 通話録音→要件ドラフト取り込み
```

顧客チャネル(`knowledge/confidential/<tenant>/connections/channel-bindings.json`)に紐づく会話は
deal stage に応じて自動でモードが切り替わる: 営業(inquiry〜contract)/
要件ヒアリング(discovery — 構造化ドラフトを増分収集)/ サポート(won 以降 —
`knowledge/confidential/<tenant>/support/known-issues.md` を接地)。binding の
`"mode"` で固定も可能。能動送信は常に承認ゲート経由。

紐付けのファイルは手で書かず、governed なコマンドで作る(テナントは登録済みで
active であること、スキーマで検証、変更は監査に残る。別テナントに紐付いた
チャネルは拒否):

```bash
pnpm kyberion customer-channel bind --tenant <t> --surface slack --channel C0123 \
  [--name <担当者>] [--org <会社>] [--language ja] [--mode sales|support|requirements_hearing]
pnpm kyberion customer-channel unbind --tenant <t> --surface slack --channel C0123  # active: false
pnpm kyberion customer-channel list --tenant <t>
```

顧客への能動送信の承認依頼には id だけが載る(共有の承認の置き場はテナントで
分かれていないため)。文面は依頼の要約にあるコマンドで、テナントの置き場から
読む: `pnpm kyberion customer-channel outbound --tenant <t> --source deals/<deal>/quote-v1.md --sha256 <hash>`
(`matches_approval` が承認で束縛した文面と同じかを示す)。

録音の文字起こしは対応 Mac ならオンデバイス(設定ゼロ、外部送信なし)。受注
(won)ハンドオフ時に、収集済み要件ドラフトはミッションの requirements draft へ
自動昇格し、completeness / signoff ゲートに接続される。

### Surface lifecycle

```bash
pnpm surfaces reconcile
pnpm surfaces status
pnpm surfaces enable --surface <id>
pnpm surfaces stop
```

### Resident dots, decisions and public ingress

```bash
pnpm kyberion dot list                # resident agents (dot charters under dots/)
pnpm kyberion dot status              # wakes, heartbeat, budget, key results, autonomy
pnpm kyberion approvals digest        # pending decisions + what ran automatically
pnpm kyberion ingress probe           # public-ingress provider readiness
pnpm kyberion ingress up --surface <id>   # expose one opted-in surface (needs approval)
```

A dot never grants itself authority: it acts under an existing role and the
autonomous-ops gate decides, per action, between run / notify / veto window /
human decision. See [resident-dot-model](../knowledge/product/architecture/resident-dot-model.md).

### Chronos

```bash
export KYBERION_LOCALHOST_AUTOADMIN=true
pnpm chronos:dev
```

### Capability discovery

```bash
pnpm run kyberion -- list
pnpm run kyberion -- search browser
pnpm run kyberion -- info browser-actuator
```

### Browser Playwright execution

Record in the Chrome extension, approve the recording, then replay through Kyberion
(not only discover the actuator):

```bash
pnpm kyberion browser run --procedure-id <id>
pnpm kyberion browser run --recording active/shared/runtime/recordings/<id>.json
pnpm kyberion procedure run <id>
```

Hand-authored examples skip the recording approval gate and call browser-actuator
directly:

```bash
pnpm kyberion browser run --adf libs/actuators/browser-actuator/examples/explore-and-export.json
```

Requires Node `>=24` and `pnpm build` (or `pnpm build:actuators`). Standalone
Chromium is the default; pass `--cdp-url` / `--cdp-port` only to attach to a
live Chrome. `--tab-id` is an optional session label for that attach, not a
CDP switch.
See `knowledge/product/architecture/browser-execution-substrate-howto.md`.

### Direct mission control

```bash
MC="node dist/scripts/mission_controller.js"
$MC start MY-TASK --tier confidential --persona ecosystem_architect
$MC status MY-TASK
$MC checkpoint MY-TASK step-1 "Progress note"
$MC reconcile-work MY-TASK --manifest active/shared/tmp/reconciliation.json --dry-run
$MC reconcile-work MY-TASK --manifest active/shared/tmp/reconciliation.json
$MC reconcile-work MY-TASK --generate --output active/shared/tmp/reconciliation-MY-TASK.scaffold.json
$MC verify MY-TASK verified "Verification summary"
$MC finish MY-TASK
```

Direct mission commands are for operators.
They are not the primary UX you should teach first.

`--generate` は現在のgit branch/commitと `NEXT_TASKS.json` から雛形を作る。雛形は
意図的にapply不可なので、証跡のパス・SHA-256・検証結果を埋めてから次を実行する。

```bash
$MC reconcile-work MY-TASK --manifest active/shared/tmp/reconciliation.json --dry-run
$MC reconcile-work MY-TASK --manifest active/shared/tmp/reconciliation.json
```

Normally, execute generated tasks with `dispatch-tickets` followed by
`dispatch-workitems`. Use `reconcile-work` when work was already completed
directly within the mission by its owner, or through another governed path before
dispatch, such as a feature branch created before the Mission tasks were
dispatched. Start from
`knowledge/product/schemas/mission-work-reconciliation.example.json` and map
every task acceptance criterion to hash-bound Evidence plus a passed
verification record.

キュー投入やdispatchの役割を明示する必要がある場合は、実行主体に合わせて
`MISSION_ROLE=mission_controller`（通常のmission制御）または
`MISSION_ROLE=slack_bridge`（Slack bridgeが所有するenqueue）を設定する。
役割を偽装して権限エラーを回避せず、失敗した場合は要求されたroleで再実行する。

Reviewer/QA tasks additionally require one `kind: review` Evidence entry that
is a JSON `artifact-review-receipt`. A Markdown review summary alone cannot
complete a reviewer task. The receipt must identify the review target,
reviewed artifact SHA-256, specialist roles, reviewer agent, and verified
independence from the implementation agent. The reviewed artifact and receipt
must both be unchanged in the source commit.

For the normal `dispatch-workitems` path, the controller generates this receipt
from the structured reviewer result and stores it under `evidence/reviews/`.
The explicit `kind: review` manifest entry is required only when adopting an
already-completed review through `reconcile-work`.
The dispatcher also rechecks `NEXT_TASKS.json` dependencies before each run;
ticket registration order does not allow delivery or retrospective tasks to
bypass an unfinished review.

Always run `--dry-run` first. Reconciliation fails without changing Mission
state when the source commit is not on the declared branch, an artifact hash
changed, Evidence is not tracked unchanged by that commit, Evidence escapes
the source repository, a criterion is unmapped, a dependency remains
unresolved, or `adopted_by` differs from the execution actor. A successful
apply writes a receipt under
`evidence/work-reconciliation/`, appends the execution ledger and audit trail,
marks only listed tasks completed, and synchronizes an existing local WorkItem.
It never closes GitHub or Jira tickets and never executes the recorded test
command.

`finish` does not create `repair-finish-exit` when normal pending tasks already
exist. Run `dispatch-workitems` for those tasks instead. If an artifact changed
after approval, only the corresponding reviewer task is reopened; rerun the
review and then repeat verify/distill/finish. A lifecycle bookkeeping mismatch
such as a stale checkpoint pauses for operator action and must not be treated
as a request to rewrite the deliverable.

### Reasoning policy

```bash
cat knowledge/product/governance/distill-policy.json
```

Use this when you need to inspect or update which backend profile and adapter is used for distillation.

### Control plane CLI

```bash
pnpm control presence tracks
pnpm control presence ref active/projects/test-web/tracks/TRK-TEST-REL1/02_define/requirements-definition.md

pnpm control chronos tracks
pnpm control chronos mission-seeds
pnpm control chronos ref knowledge/public/templates/blueprints/requirements-traceability-matrix.md
pnpm control chronos seed-track TRK-TEST-REL1 requirements-definition
```

Use this flow when you want to follow the governed operator path directly from the terminal:

```text
Project -> Track -> Gate Readiness -> Next Required Artifact -> Template/Skeleton -> Mission Seed -> Mission
```

`pnpm kyberion setup report --lifecycle --domain track` connects this flow to
the project, mission, and artifact guides. Start at the Track when you need
to know what a gate expects. Start at Concierge Deliverables or the owning
work item when you need to find an existing output and check its review or
delivery status.

If the Track view cannot connect, run `pnpm control doctor --surface chronos`.
Use `pnpm project show <project-id> --json` to inspect track status and
configured artifact requirements while the live gate view is unavailable.

For WorkItem context and linked artifacts, check the customer binding with
`pnpm onboarding:context show --customer-slug <customer-slug> --json` and run
`pnpm work session-summary --item-id <item-id> --tenant-slug <tenant-slug> --json`
from the matching authorized tenant context.

`chronos seed-track` remains permission-gated by Chronos localadmin access.

### Mission startup preflight

Operators and automation can preview Mission creation or start with
`--dry-run --json`. Parse `input.preflight.ready`; diagnostic output is sent
to stderr. Resolve any required onboarding, tenant, organization, project or
predecessor before issuing the real command.

For a planned Mission with a stored gate, run
`pnpm mission gate-pass <MISSION_ID> <GATE_ID> --dry-run --json`. Add
`--machine-only` when checking whether automation can run the gate.
This checks the Mission's startup prerequisites and validates the stored gate
definition. It does not evaluate the gate evidence. When the workflow declares
alignment approval, the alignment gate is the first gate that can activate the
Mission. The actual `gate-pass` evaluates evidence before activation and phase
advancement. A gate the workflow marks as a required human hold (`require_signature`, for
example the reverse_spec scope and code-graph holds) passes only with a human approval:
`gate-pass <ID> <GATE_ID> --request-approval`, the person runs
`pnpm kyberion approvals --approve <id>`, then
`gate-pass <ID> <GATE_ID> --approval-request-id <id>` signs the pass in their name. Admission prepared from a WorkItem uses its governed activation
flow, which records the exact admission brief before marking the Mission
active.

Queued work with missing prerequisites stays pending while the same sweep looks
for other ready entries. Dispatch from the scope used when enqueuing. Older
scoped queue entries without a binding must be enqueued again from their original
scope. The continuous owner rotates through eligible work so an item waiting for
approval cannot monopolize a limited sweep. The admission worker checks readiness before consuming
an approval. The continuous owner scaffolds the managed Project OS before
creating a linked Mission and checks again on subsequent sweeps while a
predecessor is unfinished. It also waits for operator or reviewer gates and
resumes when the current gate has a matching passed evaluation. Scoped child controllers take the scope carried by
the handoff, including when the operator has a saved Stance or tenant.

Surface retries reuse the same Mission and issuance event for the same
request and scope. When the first worker launch is uncertain, inspect the
Mission journal and use the governed `resume` path to recover it.

Use `pnpm mission status <ID> --json` to read an exact Mission status
in automation. A Mission outside the selected scope returns a lookup failure.

Use `pnpm kyberion scheduler reconcile` to inspect resident-service registration
for the current checkout. Review the enabled schedule definitions before applying
the plan, because registering the scheduler enables their configured execution.

### Authorization and disclosure checks

Before executing governed work or issuing a standing Grant, check each applicable boundary.

| Check             | What to verify                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Target resource   | In enforced service introductions, direct API actions use the dispatch URL and supported GitHub presets use `repo:<owner>/<repo>`. An unresolved or conflicting target blocks execution.                                                                                                                            |
| Allowed operation | Confirm that the capability and the resource's read/write permission cover the operation. Service introductions use the operation's own classification. A caller-supplied `resource_scope` cannot lower it.                                                                                                         |
| Credential use    | Check the active tenant or personal owner and the task's service credential binding. Resource access and data disclosure have their own checks.                                                                                                                                                                     |
| Data recipient    | Review the content and exact HTTP(S) endpoint when approving a disclosure exception. Changing the endpoint requires an exception for that endpoint. Older exceptions without an endpoint require fresh approval. A Scope Envelope that denies external egress blocks the operation before exceptions are evaluated. |

An external-I/O standing Grant requires a human decision on the grant terms. A Charter can cover an eligible operation within existing authority. When an operation requires individual approval, review the exact action and target.

For an existing tenant-owned reasoning credential used by that same tenant, Codex can run `kyberion reasoning credentials assign` and give the Owner the approval ID. The Owner can decide in Concierge → Needs you → Approvals or run `pnpm kyberion approvals --approve <id>` from their own interactive terminal in the request scope. Both routes update the same request. After that human decision, Codex runs the same assignment again to consume the matching approval and issue the Grant. This flow uses the registered credential reference. Registering or replacing the credential value follows the credential custody workflow.

Common introduction and provenance checks still default to warning mode. Confirm the effective mode for the operation before relying on a block. See the [scope governance design](../knowledge/product/architecture/scope-governance-plane.md).

Concierge returns HTTP `403` with `APPROVAL_TENANT_OWNER_REQUIRED` when the signed-in member lacks the tenant Owner role for a credential Grant. The request stays pending for the Owner.

## 9. The Smallest Teaching Version

If you have to explain Kyberion quickly, explain it like this:

1. You tell it what you want.
2. It figures out the plan.
3. It asks only when approval is needed.
4. It shows what is happening.
5. It returns the result and keeps the work inspectable.

## 10. Surface Responsibility Split

The simplest stable split is:

- `Presence Studio`
  - companion (相棒) surface for live conversation and immediate work detail
- `Chronos`
  - management control plane for state, intervention, risk, and accountability
- `Concierge` (CEO UX)
  - executive surface for outcome review and approvals

This split matters because it keeps:

- conversation smooth
- operations inspectable
- executive attention high-signal

## 11. アプリ開発ライフサイクルの回し方(E2E-05)

iOS/Android アプリの AI-DLC/SDLC を回す標準手順(コピペ可):

```bash
# 0. 前提チェック(配布まで見るなら --full)
pnpm kyberion doctor -- --runtime app --platform android        # or ios / all

# 1. code_change ミッションを作成(レビュー必須クラス)
pnpm mission create MSN-FIXTUREAPP-LOGIN-<YYYYMMDD> --mission-type code_change

# 2. SDLC 取り込み: 意図 → 要件 → 設計 → タスク分解 → NEXT_TASKS → テスト計画
pnpm pipeline --input pipelines/sdlc-cycle.json \
  --context '{"mission_id":"MSN-XXXX","project_name":"FixtureApp","intent_text":"ログイン機能を追加したい。..."}'

# 3. 実装(orchestration worker が E2E-03 の協調 — PR 協調・review 往復 — で回す)
pnpm mission start MSN-XXXX --goal "FixtureApp にログイン機能を追加"

# 4. 新規アプリなら scaffold(fixture 方式、外部ツール不要)
echo '{"op":"scaffold_app","platform":"android","app_name":"FixtureApp","bundle_id":"dev.example.fixture","dest_dir":"active/shared/tmp/fixture-app"}' > /tmp/build-input.json
node dist/libs/actuators/build-actuator/src/index.js --input /tmp/build-input.json

# 5. ビルド / テスト(ログは evidence/build/ に全量)
echo '{"op":"android_build","project_dir":"active/shared/tmp/fixture-app","mission_id":"MSN-XXXX"}' > /tmp/build-input.json
node dist/libs/actuators/build-actuator/src/index.js --input /tmp/build-input.json

# 6. デバイステスト: test-plan(test-case-adf)→ device pipeline へコンパイル
#    modeling-actuator op: test_inventory_to_device_pipeline (platform: android|ios)

# 7. ベータ配布(fastlane 委譲・approval-gate 必須)
#    knowledge/personal/deployments/<project>.json に:
#    {"adapter":"mobile-beta","platform":"android","project_dir":"active/shared/tmp/fixture-app"}
```

補足: iOS は `ios_generate_project`(xcodegen)→ `ios_build`。実機/シミュレータ検証は `KYBERION_MOBILE_TOOLCHAIN=1 pnpm vitest run tests/app-lifecycle-e2e.test.ts`。

## CLI session handoff

Before ending a tenant-bound session, run `pnpm work session-summary --item-id <id> --json`.
The next session can run the returned argument vector to read current work, attempt and effect
state. A held effect requires reconciliation before retry. The summary lists durable current
artifact registrations for the item's mission in its tenant and project. Mission artifacts can
belong to sibling tasks. Ending the session only requires retaining the item ID.

To retire a project or tenant, run `pnpm kyberion offboard <project|tenant> <id> --json`.
Review the target set. Use the returned `preview_id` with `--preview-id` alongside the existing
approval arguments when executing. Changed target sets require another preview and review.

### Project deliverables

Use `pnpm project update <PROJECT_ID> --deliverables '<JSON array>'` to register scope
commitments. Each entry carries a stable `deliverable_id`, an `outcome` contract and an
`accepting_actor_id`. Include already registered entries in subsequent updates.

Use `pnpm project submit-deliverable <PROJECT_ID> --deliverable-id <ID> --artifacts <ID,ID>`
to submit registered artifacts to the Inbox. Pass `--evidence` as a JSON object mapping
criterion text to arrays of evidence artifact IDs. The designated human issues the acceptance
receipt after reviewing the submission and its evidence.

For Mission outputs, add `--mission-id <ID>`. The approved Mission Brief must reference the
Project and Deliverable, and the submitted artifacts must belong to that Mission.
Add `--task-id <ID>` to link the submission to a task whose `deliverable_id` matches.
Include the registered Artifact for the task's declared mission-owned output file.

Use `pnpm project track create` or `pnpm project track update` with
`--required-deliverable-ids <ID,ID>` to require accepted Project commitments at completion.
A required ID needs a matching human acceptance receipt before the track can complete.

### Bounded project plan

`pnpm project create` and `pnpm project bootstrap` require a plan with start and end dates.
Use `pnpm project update <PROJECT_ID> --plan '<plan JSON>'` to adopt a plan for an existing
project or update its dates, milestones, budget and resources.

```json
{
  "start_date": "2026-12-01",
  "end_date": "2026-12-31",
  "milestones": [],
  "budget": { "currency": "JPY", "amount_minor": 50000 },
  "resources": { "member_ids": [], "nhi_ids": [], "max_parallel": 2 }
}
```

### Organization assets

Use `pnpm organization information-assets list --tenant <tenant> --organization-id <id>`
to read the organization catalog and its current version. Prepare a JSON record with
`asset_id`, `kind`, `name`, `resource_refs` and an optional `parent_asset_id`.

```bash
pnpm organization information-assets save-asset --tenant <tenant> --organization-id <id> \
  --file <asset-json> --expected-version <version>
```

The command previews the new catalog version. Add `--apply` to save it. Valid kinds are
`repository`, `service`, `dataset` and `knowledge_collection`. Use an empty array when
there are no resource references.

To copy an existing Project's repository, service binding and Vault references into
the organization catalog, preview the migration first.

```bash
pnpm organization information-assets migrate-project --tenant <tenant> --organization-id <id> \
  --project-id <project> --expected-version <version>
```

Add `--apply` to save the generated assets and link their IDs to the Project. Project-scoped
asset reads return those linked records. The Project's existing references remain available
during the reader cutover. If linking is interrupted after the catalog is saved, repeat with
the current catalog version. The same source references produce the same Asset IDs.

To inspect the resolved repository, service binding and Vault references for a Project:

```bash
pnpm organization information-assets project-resources --tenant <tenant> --organization-id <id> --project-id <project>
```

The read uses linked Asset records and retains legacy references that have not been migrated.

To add an accepted Deliverable to a linked Asset's delivery history, use the human delivery
receipt whose destination is `asset:<asset-id>`. Put `assetId` and `receiptId` in a JSON file.
Include `missionId` and `taskId` when the receipt was recorded in that lane.

```bash
pnpm organization information-assets record-delivery --tenant <tenant> --organization-id <id> --project-id <project> --file <receipt.json> --expected-version <version>
```

The command previews the change. Add `--apply` to record it. Retrying with the current
catalog version returns the existing delivery record. New acceptance receipts bind the Artifact
record and, for workspace files, its content hash. If a file changes before delivery, submit
the new version for acceptance. Previously issued receipts retain their original verification scope.
Catalog reads expose the most recently recorded handover with an Artifact version as
`current_delivery`. A Project-scoped read uses only that Project's handovers.

### Project dependency waits

`pnpm project show <PROJECT_ID>` lists waiting WorkItems and the predecessors they depend on.
The message identifies unfinished work, missing acceptance evidence, missing main convergence,
or recorded evidence that could not be verified. Use `--json` for the `dependency_waits` field.
In Concierge Mission Intelligence, focus a Project and expand **Waiting on dependencies**.

### Project Standing Mandate

Create a scope JSON object with `organization_id`, `project_id`, `principal_id`, `allowed_paths`
and `budget` (`currency` and `amount_minor`). Use `phase_ids` to limit the grant to named Phases.
Allowed paths are repository-relative files or directories ending in `/**`.

```bash
pnpm kyberion grants grant --capability factory.project_delivery --tenant <tenant> \
  --project-delivery '<scope-json>' --purpose '<purpose>' --request-approval
```

After the owner approves, run the same command with `--approval-request-id <id>` in place of
`--request-approval`. The current Project delivery resolver checks the precise scope and the
approval on each lookup. Factory runtime integration and project-wide spending enforcement are
still in development.
